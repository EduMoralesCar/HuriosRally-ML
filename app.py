"""
Microservicio REST de Clasificación de Intenciones con Machine Learning (FastAPI)
+ Puente de Conexión a WhatsApp Real (+51 937 395 986)
+ Registro Persistente Versionado, Validación de Entradas y Degradación Controlada (PROY - Semana 17)
Proyecto: HURIOS RALLY E.I.R.L. (RUC 20492248933)
"""
import json
import os
import urllib.error
import time
import re
import shutil
import subprocess
import urllib.request
import uuid
from datetime import datetime
from pathlib import Path
from typing import Any, Optional

import joblib
import numpy as np
import pandas as pd
from fastapi import FastAPI, HTTPException, Depends, Header
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field

import catalogo
import filtro_previo
from reentrenar import MODEL_VERSION, main as entrenar_modelo
from train_pipeline import MODELS_DIR, normalizar_texto_mecanico

UMBRAL_DERIVACION_OPTIMO = 0.68
UMBRAL_SPAM_SEGURO = 0.80

app = FastAPI(
    title="Hurios Rally ML - Clasificador de Consultas & Bot WhatsApp (PROY Semana 17)",
    description=(
        "Servicio en producción de clasificación supervisada multiclase (COTIZACION, CONSULTA_TECNICA, "
        "ESTADO_PEDIDO, SPAM), enriquecimiento con catálogo PostgreSQL, registro auditado de predicciones "
        "con versión/hash y degradación controlada."
    ),
    version="2.0.0",
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

BASE_DIR = Path(__file__).resolve().parent
MODEL_PATH = MODELS_DIR / "modelo_intenciones_hurios.joblib"
METRICS_PATH = MODELS_DIR / "metricas_evaluacion.json"
PREDICTIONS_LOG_PATH = MODELS_DIR / "registro_predicciones_proy.json"
BRIDGE_SCRIPT = BASE_DIR / "whatsapp_bridge" / "bridge.js"
BRIDGE_PORT = int(os.environ.get("WHATSAPP_BRIDGE_PORT", "3001"))

pipeline_ml = None
metricas_ml = {}
bridge_process: Optional[subprocess.Popen] = None

class ChatBotRequest(BaseModel):
    id: str
    accion: Optional[str] = None
    reactivacion: Optional[str] = None


class HorarioBotRequest(BaseModel):
    siempre: bool
    inicio: str
    fin: str


class ConsultaClienteRequest(BaseModel):
    texto_cliente: str = Field(
        ...,
        description="Mensaje enviado por el cliente vía WhatsApp o Web",
        examples=["Buenas noches maestro, ¿tienes kit de cilindro para mi bajajita Torito RE 205 y a cuánto sale?"],
    )
    hora_del_dia: Optional[int] = Field(
        default=None,
        description="Hora del mensaje (0-23). Si no se envía, toma la hora actual del servidor.",
    )
    umbral_decision: Optional[float] = Field(
        default=UMBRAL_DERIVACION_OPTIMO,
        description="Umbral configurable de confianza (0.50 a 0.95) para derivación a asesor humano.",
    )
    simular_fallo_servicio: Optional[bool] = Field(
        default=False,
        description="Permite demostrar en vivo el protocolo de Degradación Controlada cuando el modelo no responde o cae.",
    )
    canal: Optional[str] = Field(default="WEB_MVP", description="Canal de origen (WHATSAPP_REAL | WEB_MVP)")


class PairCodeRequest(BaseModel):
    phone: str = Field(default="51937395986", description="Número de WhatsApp a vincular")


class ProductoSugeridoSchema(BaseModel):
    id: int
    nombre: str
    categoria: str
    precio_soles: float
    stock_disponible: int


class PrediccionIntencionResponse(BaseModel):
    id_conversacion: str
    timestamp_primer_mensaje: str
    texto_cliente: str
    texto_normalizado: str
    intencion_predicha: str
    confianza_modelo: float
    probabilidades: dict[str, float]
    hora_del_dia: int
    es_fuera_horario: bool
    requiere_derivacion_humana: bool
    accion_negocio_sugerida: str
    explicacion_negocio: str
    respuesta_automatica_bot: str
    monto_potencial_soles: float
    productos_sugeridos_supabase: list[ProductoSugeridoSchema]
    modelo_utilizado: str
    version_modelo: str
    hash_modelo: str
    umbral_aplicado: float
    modo_operacion: str


def registrar_prediccion_persistente(registro: dict) -> None:
    """
    Requisito Sección 3 Paso 2b (Modelo servido) y Sección 4 (Integración ML):
    Cada predicción queda registrada con entrada, salida, probabilidad, versión del modelo y fecha/hora.
    """
    PREDICTIONS_LOG_PATH.parent.mkdir(parents=True, exist_ok=True)
    historial = []
    if PREDICTIONS_LOG_PATH.exists():
        try:
            historial = json.loads(PREDICTIONS_LOG_PATH.read_text(encoding="utf-8"))
            if not isinstance(historial, list):
                historial = []
        except Exception:
            historial = []
    historial.insert(0, registro)
    historial = historial[:200]
    PREDICTIONS_LOG_PATH.write_text(
        json.dumps(historial, indent=2, ensure_ascii=False), encoding="utf-8"
    )


def iniciar_puente_whatsapp():
    global bridge_process
    if bridge_process is not None and bridge_process.poll() is None:
        return
    node_bin = shutil.which("node")
    if node_bin and BRIDGE_SCRIPT.exists():
        try:
            bridge_process = subprocess.Popen(
                [node_bin, str(BRIDGE_SCRIPT)],
                cwd=str(BASE_DIR),
                env={**os.environ, "WHATSAPP_BRIDGE_PORT": str(BRIDGE_PORT)},
            )
        except Exception as e:
            print(f"[HuriosRally-ML] No se pudo iniciar whatsapp_bridge: {e}")


def consultar_bridge(method: str, path: str, payload: Optional[dict] = None) -> Any:
    iniciar_puente_whatsapp()
    url = f"http://127.0.0.1:{BRIDGE_PORT}{path}"
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    req = urllib.request.Request(
        url,
        data=data,
        headers={"Content-Type": "application/json"},
        method=method,
    )
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except Exception as e:
        return {
            "status": "STARTING",
            "qr_data_url": None,
            "connected_phone": None,
            "target_phone": "51937395986",
            "detail": f"Iniciando conector de WhatsApp... ({e})",
        }


@app.on_event("startup")
def cargar_modelo():
    global pipeline_ml, metricas_ml
    if not MODEL_PATH.exists() or not METRICS_PATH.exists():
        entrenar_modelo()
    pipeline_ml = joblib.load(MODEL_PATH)
    with open(METRICS_PATH, "r", encoding="utf-8") as f:
        metricas_ml = json.load(f)
    iniciar_puente_whatsapp()


@app.get("/health")
def health_check():
    return {
        "status": "UP",
        "service": "HuriosRally-ML",
        "model_loaded": pipeline_ml is not None,
        "model_version": metricas_ml.get("version_modelo", MODEL_VERSION),
        "model_hash": metricas_ml.get("hash_artefacto_joblib", ""),
        "decision_threshold": metricas_ml.get("umbral_derivacion_humana", UMBRAL_DERIVACION_OPTIMO),
        "winner_model": metricas_ml.get("modelo_ganador", ""),
        "test_f1_macro": metricas_ml.get("f1_macro_ganador"),
    }


@app.get("/model-info")
def obtener_info_modelo():
    if not metricas_ml:
        raise HTTPException(status_code=503, detail="Métricas del modelo no disponibles")
    return metricas_ml


_sesiones_admin: dict[str, float] = {}


def _llamar_backend(method: str, path: str, autorizacion: str):
    req = urllib.request.Request(f"{catalogo.BACKEND_URL}{path}", method=method,
                                 headers={"Authorization": autorizacion})
    with urllib.request.urlopen(req, timeout=15) as resp:
        return json.loads(resp.read().decode("utf-8") or "{}")


def solo_admin(authorization: Optional[str] = Header(default=None)):
    """El panel y el WhatsApp solo los usa un administrador: el backend valida su sesión."""
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="Inicia sesión como administrador.")
    if _sesiones_admin.get(authorization, 0) > time.time():
        return
    try:
        _llamar_backend("GET", "/api/bot/verificar", authorization)
    except urllib.error.HTTPError as error:
        raise HTTPException(status_code=403 if error.code in (401, 403) else 502,
                            detail="No tienes permiso de administrador.")
    except Exception:
        raise HTTPException(status_code=502, detail="No se pudo validar la sesión con el backend.")
    _sesiones_admin[authorization] = time.time() + 60
    # Entrega al bot su clave de respaldo la primera vez (no requiere variables de entorno)
    try:
        if consultar_bridge("GET", "/panel").get("respaldo") is False:
            token = _llamar_backend("POST", "/api/bot/token", authorization)["token"]
            consultar_bridge("POST", "/token", {"token": token})
    except Exception as error:
        print(f"[HuriosRally-ML] No se pudo configurar el respaldo del bot: {error}")


@app.get("/predictions-log", dependencies=[Depends(solo_admin)])
def obtener_log_predicciones():
    if PREDICTIONS_LOG_PATH.exists():
        try:
            return json.loads(PREDICTIONS_LOG_PATH.read_text(encoding="utf-8"))
        except Exception:
            return []
    return []


@app.get("/whatsapp/status", dependencies=[Depends(solo_admin)])
def whatsapp_status():
    return consultar_bridge("GET", "/status")


def _panel(respuesta):
    if "chats" not in respuesta:
        raise HTTPException(status_code=503, detail="El conector de WhatsApp no está disponible todavía.")
    return respuesta


@app.get("/whatsapp/panel", dependencies=[Depends(solo_admin)])
def whatsapp_panel():
    return _panel(consultar_bridge("GET", "/panel"))


@app.post("/whatsapp/chat", dependencies=[Depends(solo_admin)])
def whatsapp_chat(req: ChatBotRequest):
    return _panel(consultar_bridge("POST", "/chat", req.dict(exclude_none=True)))


@app.post("/whatsapp/config", dependencies=[Depends(solo_admin)])
def whatsapp_config(req: HorarioBotRequest):
    return _panel(consultar_bridge("POST", "/config", req.dict()))


@app.post("/whatsapp/connect", dependencies=[Depends(solo_admin)])
def whatsapp_connect():
    return consultar_bridge("POST", "/connect", {})


@app.post("/whatsapp/pair-code", dependencies=[Depends(solo_admin)])
def whatsapp_pair_code(req: PairCodeRequest):
    return consultar_bridge("POST", "/pair-code", {"phone": req.phone})


@app.post("/whatsapp/logout", dependencies=[Depends(solo_admin)])
def whatsapp_logout():
    return consultar_bridge("POST", "/logout", {})


@app.post("/predict", response_model=PrediccionIntencionResponse)
def predecir_intencion(req: ConsultaClienteRequest):
    # -------------------------------------------------------------------------
    # 1. VALIDACIÓN DE ENTRADAS INVÁLIDAS (Sección 3 Paso 3 y Sección 4)
    # -------------------------------------------------------------------------
    texto_limpio_input = (req.texto_cliente or "").strip()
    if len(texto_limpio_input) < 2:
        raise HTTPException(
            status_code=422,
            detail="Entrada inválida rechazada: El mensaje del cliente está vacío o tiene menos de 2 caracteres.",
        )
    if not re.search(r"[a-zA-ZáéíóúÁÉÍÓÚñÑ0-9]", texto_limpio_input):
        raise HTTPException(
            status_code=422,
            detail="Entrada inválida rechazada: El mensaje contiene únicamente símbolos o signos sin contenido textual válido.",
        )
    if len(texto_limpio_input) > 1000:
        raise HTTPException(
            status_code=422,
            detail="Entrada inválida rechazada: El mensaje excede la longitud máxima permitida (1,000 caracteres).",
        )
    if req.hora_del_dia is not None and (req.hora_del_dia < 0 or req.hora_del_dia > 23):
        raise HTTPException(
            status_code=422,
            detail=f"Entrada inválida rechazada: La hora_del_dia ({req.hora_del_dia}) está fuera del rango permitido [0..23].",
        )
    umbral = req.umbral_decision if req.umbral_decision is not None else UMBRAL_DERIVACION_OPTIMO
    if umbral < 0.50 or umbral > 0.95:
        raise HTTPException(
            status_code=422,
            detail=f"Entrada inválida rechazada: El umbral de decisión ({umbral}) debe estar entre 0.50 y 0.95.",
        )

    ahora = datetime.now()
    fecha_str = ahora.strftime("%Y-%m-%d %H:%M:%S")
    hora = req.hora_del_dia if req.hora_del_dia is not None else ahora.hour
    es_fuera_horario = (hora >= 18) or (hora < 8)
    version_actual = metricas_ml.get("version_modelo", MODEL_VERSION)
    texto_norm = normalizar_texto_mecanico(texto_limpio_input)
    modo_operacion = "INFERENCIA_ML_NORMAL"
    modelo_utilizado = metricas_ml.get("modelo_ganador", "")
    productos = []

    deteccion = None if req.simular_fallo_servicio else filtro_previo.detectar(texto_limpio_input)
    if deteccion:
        # Etiqueta interna resuelta antes del modelo
        pred_clase, confianza = deteccion
        prob_dict = {}
        requiere_humano = pred_clase == "ASESOR"
        modo_operacion = "FILTRO_PREVIO"
        modelo_utilizado = "Filtro previo por similitud"
        if pred_clase == "SALUDO":
            respuesta_bot = filtro_previo.RESPUESTA_SALUDO
            accion_final = "Saludo respondido automáticamente."
        else:
            respuesta_bot = filtro_previo.RESPUESTA_ASESOR
            accion_final = "El cliente pidió atención humana: responder desde el WhatsApp de la tienda."
        explicacion_negocio = ("Etiqueta interna asignada por el filtro previo (similitud con ejemplos); "
                               "el mensaje no pasa por el modelo de cuatro intenciones.")
    else:
        try:
            if req.simular_fallo_servicio:
                raise RuntimeError("Simulación de caída del motor ML.")
            if pipeline_ml is None:
                cargar_modelo()
            probs = pipeline_ml.predict_proba(pd.DataFrame([{"texto_normalizado": texto_norm}]))[0]
            clases = [str(c) for c in pipeline_ml.classes_]
            prob_dict = {c: round(float(p), 4) for c, p in zip(clases, probs)}
            pred_clase = clases[int(np.argmax(probs))]
            confianza = round(float(max(probs)), 4)
            if pred_clase == "SPAM":
                # Solo se archiva con certeza alta; ante la duda decide una persona
                requiere_humano = confianza < UMBRAL_SPAM_SEGURO
            else:
                requiere_humano = confianza < umbral or (pred_clase == "CONSULTA_TECNICA" and confianza < 0.82)
            if requiere_humano:
                modo_operacion = "ESCALAMIENTO_POR_UMBRAL_BAJO"
        except Exception as error:
            print(f"[HuriosRally-ML] Degradación controlada: {error}")
            modo_operacion = "DEGRADACION_CONTROLADA_FALLBACK"
            if re.search(r"(yape|plin|pedido|boleta|factura|pague|despacho|voucher)", texto_norm):
                pred_clase = "ESTADO_PEDIDO"
            elif re.search(r"(compatible|calza|medida|humo|fuerza|adapta|suena)", texto_norm):
                pred_clase = "CONSULTA_TECNICA"
            else:
                pred_clase = "COTIZACION"
            confianza = 0.5
            prob_dict = {}
            requiere_humano = True
            modelo_utilizado = "Regla manual de respaldo"

        if pred_clase in ("COTIZACION", "CONSULTA_TECNICA"):
            productos = catalogo.buscar(texto_norm)

        acciones = {
            "COTIZACION": "Enviar precio y stock del catálogo con las opciones de pago.",
            "CONSULTA_TECNICA": "Un asesor debe confirmar la compatibilidad antes de vender.",
            "ESTADO_PEDIDO": "Verificar el pedido y el comprobante de pago antes de informar.",
            "SPAM": "Archivar como mensaje ajeno al negocio.",
        }
        accion_final = acciones[pred_clase]
        if requiere_humano:
            accion_final = f"Atención asistida: {accion_final}"
        lineas = "\n".join(f"• {p['nombre']} — S/ {p['precio_soles']:.2f} (Stock: {p['stock_disponible']} und.)"
                           for p in productos)
        if modo_operacion == "DEGRADACION_CONTROLADA_FALLBACK":
            respuesta_bot = ("¡Hola! Recibimos tu consulta en Hurios Rally. Un asesor (+51 937 395 986) "
                             "te confirmará la información en breve.")
        elif pred_clase == "SPAM":
            respuesta_bot = ("Recibimos tu mensaje. Un asesor lo revisará." if requiere_humano
                             else "Mensaje archivado como publicidad no deseada.")
        elif pred_clase == "ESTADO_PEDIDO":
            respuesta_bot = ("¡Hola! Para revisar tu pedido o pago, indícanos tu número de pedido. "
                             "Un asesor verificará el comprobante.")
        elif productos:
            cierre = ("Puedes comprarlo y pagarlo en nuestra tienda web."
                      if pred_clase == "COTIZACION"
                      else "Un asesor confirmará si es compatible con tu vehículo: indícanos modelo y año.")
            respuesta_bot = f"¡Hola! Esto encontramos en nuestro catálogo:\n{lineas}\n{cierre}"
        else:
            respuesta_bot = "¡Hola! ¿Qué repuesto necesitas y para qué modelo y año de vehículo?"
        explicacion_negocio = f"Intención {pred_clase} con {confianza * 100:.1f}% de confianza."
        if productos:
            explicacion_negocio += f" Producto principal del catálogo: S/ {productos[0]['precio_soles']:.2f}."

    respuesta_obj = PrediccionIntencionResponse(
        id_conversacion=str(uuid.uuid4()),
        timestamp_primer_mensaje=fecha_str,
        texto_cliente=texto_limpio_input,
        texto_normalizado=texto_norm,
        intencion_predicha=pred_clase,
        confianza_modelo=confianza,
        probabilidades=prob_dict,
        hora_del_dia=hora,
        es_fuera_horario=es_fuera_horario,
        requiere_derivacion_humana=requiere_humano,
        accion_negocio_sugerida=accion_final,
        explicacion_negocio=explicacion_negocio,
        respuesta_automatica_bot=respuesta_bot,
        monto_potencial_soles=productos[0]["precio_soles"] if productos else 0.0,
        productos_sugeridos_supabase=productos,
        modelo_utilizado=modelo_utilizado,
        version_modelo=version_actual,
        hash_modelo=metricas_ml.get("hash_artefacto_joblib", ""),
        umbral_aplicado=umbral,
        modo_operacion=modo_operacion,
    )

    registrar_prediccion_persistente(respuesta_obj.dict())
    return respuesta_obj
