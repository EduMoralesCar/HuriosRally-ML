"""
Filtro previo al modelo: reconoce saludos y pedidos de atención humana por similitud
con ejemplos (data/filtro_previo_ejemplos.csv).

SALUDO y ASESOR son etiquetas internas del sistema, no clases del modelo: se resuelven
antes de clasificar. El modelo sigue teniendo cuatro intenciones.
"""
import re
import unicodedata
from functools import lru_cache
from pathlib import Path

import pandas as pd
from sklearn.feature_extraction.text import TfidfVectorizer
from sklearn.metrics.pairwise import cosine_similarity

BASE = Path(__file__).resolve().parent
UMBRALES = {"SALUDO": 0.80, "ASESOR": 0.62}
RESPUESTA_SALUDO = "¡Hola! 👋 Gracias por escribir a Hurios Rally.\n¿En qué podemos ayudarte?"
RESPUESTA_ASESOR = ("Claro, te vamos a comunicar con un asesor de Hurios Rally. "
                    "En breve te responderá por este mismo chat.")
PIDE_PERSONA = re.compile(
    r"\b(hablar|comunic\w*|pasa\w*|atien\w*|atender|quiero|necesito)\b.{0,30}"
    r"\b(asesor\w*|humano|persona|vendedor\w*|encargad\w*)\b")


def limpiar(texto: str) -> str:
    t = unicodedata.normalize("NFKD", (texto or "").lower())
    t = "".join(c for c in t if not unicodedata.combining(c))
    t = re.sub(r"[^a-z0-9\s]", " ", t)
    t = re.sub(r"(.)\1{2,}", r"\1", t)
    return re.sub(r"\s+", " ", t).strip()


@lru_cache(maxsize=1)
def _indice():
    ejemplos = pd.read_csv(BASE / "data" / "filtro_previo_ejemplos.csv")
    otros = []
    for nombre in ("dataset_hurios_rally_500.csv", "mensajes_cortos_simulados.csv"):
        otros += pd.read_csv(BASE / "data" / nombre)["texto_cliente"].tolist()
    textos = [limpiar(t) for t in ejemplos.texto] + [limpiar(t) for t in otros]
    etiquetas = ejemplos.etiqueta.tolist() + ["OTRO"] * len(otros)
    vectorizador = TfidfVectorizer(analyzer="char_wb", ngram_range=(2, 4), sublinear_tf=True)
    return vectorizador, vectorizador.fit_transform(textos), etiquetas


def detectar(texto: str):
    """Devuelve (etiqueta, similitud) o None si el mensaje debe ir al modelo."""
    t = limpiar(texto)
    if not t:
        return None
    vectorizador, matriz, etiquetas = _indice()
    similitudes = cosine_similarity(vectorizador.transform([t]), matriz)[0]
    mejor = int(similitudes.argmax())
    etiqueta, valor = etiquetas[mejor], float(similitudes[mejor])
    if etiqueta in UMBRALES and valor >= UMBRALES[etiqueta]:
        return etiqueta, round(min(valor, 1.0), 4)
    if PIDE_PERSONA.search(t):
        propio = max(s for s, e in zip(similitudes, etiquetas) if e == "ASESOR")
        return "ASESOR", round(float(min(propio, 1.0)), 4)
    return None
