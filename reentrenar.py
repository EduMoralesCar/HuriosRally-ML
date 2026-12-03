"""
Entrenamiento del modelo publicado (v2.2.0), con las mismas 4 intenciones.

- Solo usa el texto (sin variables derivadas de las plantillas).
- Separa entrenamiento y prueba por familia de frase.
- Los 30 registros reales quedan fuera de entrenamiento y selección.
- Añade mensajes cortos SIMULADOS, guardados aparte en data/.
El modelo anterior (v2.1.0) se conserva en models/v2.1.0/.
"""
import hashlib
import json
import random
import re
import warnings
from pathlib import Path

import joblib
import numpy as np
import pandas as pd
from sklearn.compose import ColumnTransformer
from sklearn.ensemble import RandomForestClassifier
from sklearn.feature_extraction.text import TfidfVectorizer
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import classification_report, confusion_matrix, f1_score
from sklearn.model_selection import GridSearchCV, StratifiedGroupKFold
from sklearn.naive_bayes import MultinomialNB
from sklearn.pipeline import Pipeline
from sklearn.svm import SVC

import generate_dataset as gd
from train_pipeline import CLASES_ORDENADAS, normalizar_texto_mecanico

warnings.filterwarnings("ignore")
SEED = 42
MODEL_VERSION = "v2.2.0"
BASE = Path(__file__).resolve().parent
SALIDA = BASE / "models"
CORTOS_CSV = BASE / "data" / "mensajes_cortos_simulados.csv"

PIEZAS = [
    "faro", "espejo", "bujía", "cadena", "llanta", "cámara", "aceite", "zapata", "pastillas",
    "batería", "carburador", "filtro de aire", "cable de acelerador", "amortiguador", "culata",
    "pistón", "embrague", "estator", "claxon", "parabrisas", "asiento", "tubo de escape",
    "retén", "rodaje", "regulador",
]

PLANTILLAS_CORTAS = {
    "COTIZACION": [
        "tienen {p}", "tienes {p} para moto lineal", "cuánto el {p}", "precio del {p}",
        "a cómo está el {p}", "busco {p}", "necesito {p}", "venden {p}", "hay stock de {p}",
        "me cotizas {p}", "quiero comprar {p}", "{p} para torito cuánto", "cuánto vale {p}",
        "quisiera un {p} para mi moto", "me das precio de {p} porfa", "tendrán {p} disponible",
    ],
    "CONSULTA_TECNICA": [
        "mi moto no prende", "el {p} le queda a mi moto", "qué {p} me recomiendas",
        "suena raro el {p}", "mi {p} está fallando", "cómo sé si el {p} está malo",
        "ese {p} sirve para tvs", "mi torito se apaga solo", "bota aceite por el {p}",
        "el {p} es compatible", "qué medida de {p} lleva", "cada cuánto cambio el {p}",
        "se recalienta el motor", "no arranca en frío", "el {p} vibra mucho",
    ],
    "ESTADO_PEDIDO": [
        "no me llegó mi pedido", "ya llegó mi pedido", "cuándo llega mi {p}", "ya pagué",
        "te mandé el voucher", "dónde está mi pedido", "mi compra sigue pendiente",
        "ya está listo para recoger", "pagué por yape el {p}", "no me mandaron la boleta",
        "cuándo sale el envío", "confirma mi pago", "quiero saber de mi orden",
        "hice el depósito", "todavía no recibo mi {p}",
    ],
    "SPAM": [
        "ganaste un premio haz clic aquí", "préstamo aprobado sin requisitos",
        "gana dinero desde casa", "vendo mi mototaxi usada", "oferta de internet para tu hogar",
        "sigue nuestra página y gana", "te ofrecemos publicidad para tu negocio",
        "alquilo local comercial", "inversión en criptomonedas con ganancia segura",
        "compartan esta cadena", "vendemos seguros de vida", "curso gratis inscríbete en el enlace",
        "busco trabajo dejo mi currículum", "rifa solidaria compra tu boleto",
        "crédito rápido sin aval escríbenos",
    ],
}
PREFIJOS = ["", "hola ", "buenas ", "maestro ", "buenas noches ", "disculpe "]
SUFIJOS = ["", " porfa", " amigo", "?", " urgente"]


def generar_cortos() -> pd.DataFrame:
    rng = random.Random(SEED)
    filas, vistos = [], set()
    for clase, plantillas in PLANTILLAS_CORTAS.items():
        for n, plantilla in enumerate(plantillas):
            for _ in range(10):
                suf = rng.choice(SUFIJOS) if clase != "SPAM" else rng.choice(["", " ya", " hoy"])
                texto = rng.choice(PREFIJOS) + plantilla.format(p=rng.choice(PIEZAS)) + suf
                if texto not in vistos:
                    vistos.add(texto)
                    filas.append({"texto_cliente": texto, "intencion_predicha": clase,
                                  "origen": "simulado", "familia": f"corto-{clase}-{n}"})
    return pd.DataFrame(filas)


def familia_de_plantilla(textos: pd.Series) -> list[str]:
    plantillas = (gd.PLANTILLAS_COTIZACION + gd.PLANTILLAS_CONSULTA_TECNICA
                  + gd.PLANTILLAS_ESTADO_PEDIDO + gd.PLANTILLAS_SPAM
                  + [c[0] for c in gd.CASOS_FRONTERA_AMBIGUOS])
    patrones = [re.compile("^" + re.sub(r"\\\{(prod_corto|monto|num_ped)\\\}", ".+?", re.escape(p))
                           + r"(, .*| código promo \d+)?$") for p in plantillas]
    familias = []
    for texto in textos:
        indice = next((i for i, r in enumerate(patrones) if r.match(texto)), None)
        if indice is None:
            raise ValueError("Hay un mensaje simulado sin plantilla conocida")
        familias.append(f"plantilla-{indice}")
    return familias


def tfidf_texto() -> ColumnTransformer:
    return ColumnTransformer([
        ("palabras", TfidfVectorizer(ngram_range=(1, 2), sublinear_tf=True,
                                     strip_accents="unicode"), "texto_normalizado"),
        ("caracteres", TfidfVectorizer(analyzer="char_wb", ngram_range=(3, 5), min_df=2,
                                       sublinear_tf=True, strip_accents="unicode"), "texto_normalizado"),
    ])


MODELOS = {
    "Regresión Logística Multiclase": (LogisticRegression(max_iter=3000, random_state=SEED),
                                       {"clf__C": [0.3, 1.0, 3.0, 10.0], "clf__class_weight": [None, "balanced"]}),
    "SVM": (SVC(probability=True, random_state=SEED), {"clf__C": [0.5, 1.0, 3.0], "clf__kernel": ["linear"]}),
    "Random Forest": (RandomForestClassifier(random_state=SEED), {"clf__n_estimators": [200]}),
    "Naive Bayes": (MultinomialNB(), {"clf__alpha": [0.1, 0.5, 1.0]}),
}


def preparar(df: pd.DataFrame) -> pd.DataFrame:
    df = df.copy()
    df["texto_normalizado"] = df["texto_cliente"].apply(normalizar_texto_mecanico)
    return df


def main() -> None:
    base = pd.read_csv(BASE / "data" / "dataset_hurios_rally_500.csv")
    reales = preparar(base[base.origen == "real"])
    simulados = base[base.origen == "simulado"][["texto_cliente", "intencion_predicha", "origen"]].copy()
    simulados["familia"] = familia_de_plantilla(simulados.texto_cliente)
    cortos = generar_cortos()
    cortos.to_csv(CORTOS_CSV, index=False, encoding="utf-8")
    datos = preparar(pd.concat([simulados, cortos], ignore_index=True))
    datos = datos.drop_duplicates("texto_normalizado").reset_index(drop=True)
    datos = datos[~datos.texto_normalizado.isin(reales.texto_normalizado)].reset_index(drop=True)

    X, y, g = datos[["texto_normalizado"]], datos.intencion_predicha, datos.familia
    i_train, i_test = next(StratifiedGroupKFold(5, shuffle=True, random_state=SEED).split(X, y, g))
    assert not set(g.iloc[i_train]) & set(g.iloc[i_test])
    cv = StratifiedGroupKFold(4, shuffle=True, random_state=SEED)

    resultados, mejor = {}, None
    for nombre, (estimador, grilla) in MODELOS.items():
        busqueda = GridSearchCV(Pipeline([("preprocessor", tfidf_texto()), ("clf", estimador)]),
                                grilla, cv=cv, scoring="f1_macro")
        busqueda.fit(X.iloc[i_train], y.iloc[i_train], groups=g.iloc[i_train])
        pred_modelo = busqueda.predict(X.iloc[i_test])
        informe = classification_report(y.iloc[i_test], pred_modelo, output_dict=True)
        resultados[nombre] = {
            "cv_f1_macro_mean": round(float(busqueda.best_score_), 4),
            "train_f1_macro": round(float(f1_score(y.iloc[i_train], busqueda.predict(X.iloc[i_train]), average="macro")), 4),
            "test_accuracy": round(float(informe["accuracy"]), 4),
            "test_precision_macro": round(float(informe["macro avg"]["precision"]), 4),
            "test_recall_macro": round(float(informe["macro avg"]["recall"]), 4),
            "test_f1_macro": round(float(informe["macro avg"]["f1-score"]), 4),
            "parametros": busqueda.best_params_,
        }
        if mejor is None or busqueda.best_score_ > mejor[1]:
            mejor = (nombre, busqueda.best_score_, busqueda.best_estimator_)

    nombre, _, modelo = mejor
    pred = modelo.predict(X.iloc[i_test])
    pred_reales = modelo.predict(reales[["texto_normalizado"]])
    SALIDA.mkdir(parents=True, exist_ok=True)
    ruta = SALIDA / "modelo_intenciones_hurios.joblib"
    joblib.dump(modelo, ruta)
    metricas = {
        "version_modelo": MODEL_VERSION,
        "hash_artefacto_joblib": hashlib.sha256(ruta.read_bytes()).hexdigest()[:12],
        "modelo_ganador": nombre,
        "clases": CLASES_ORDENADAS,
        "registros_entrenamiento": int(len(i_train)),
        "registros_prueba_familias_no_vistas": int(len(i_test)),
        "modelos_comparados": resultados,
        "cv_f1_macro_ganador": resultados[nombre]["cv_f1_macro_mean"],
        "f1_macro_ganador": round(float(f1_score(y.iloc[i_test], pred, average="macro")), 4),
        "umbral_derivacion_humana": 0.68,
        "umbral_spam_seguro": 0.80,
        "semilla_reproducibilidad": SEED,
        "test_f1_macro": round(float(f1_score(y.iloc[i_test], pred, average="macro")), 4),
        "test_por_clase": classification_report(y.iloc[i_test], pred, output_dict=True),
        "test_matriz": confusion_matrix(y.iloc[i_test], pred, labels=CLASES_ORDENADAS).tolist(),
        "reales_aciertos": int((pred_reales == reales.intencion_predicha).sum()),
        "reales_total": int(len(reales)),
        "reales_f1_macro": round(float(f1_score(reales.intencion_predicha, pred_reales, average="macro")), 4),
    }
    (SALIDA / "metricas_evaluacion.json").write_text(
        json.dumps(metricas, indent=2, ensure_ascii=False), encoding="utf-8")

    for n, r in resultados.items():
        print(f"{n}: CV {r['cv_f1_macro_mean']} | train {r['train_f1_macro']} | acc {r['test_accuracy']} | "
              f"P {r['test_precision_macro']} | R {r['test_recall_macro']} | F1 {r['test_f1_macro']}")
    print("Publicado:", nombre, metricas["hash_artefacto_joblib"], "| 30 reales:", metricas["reales_aciertos"])


if __name__ == "__main__":
    main()
