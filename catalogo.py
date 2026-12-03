"""
Búsqueda de productos por coincidencia de texto en el catálogo del backend (no es un
motor de recomendación). Tolera singular/plural, errores de tipeo (similitud por
fragmentos de letras) y sinónimos o jerga. Si no hay coincidencia o el backend no
responde, no se devuelve ningún producto: no se inventan precios.
"""
import json
import os
import re
import time
import unicodedata
import urllib.request

from sklearn.feature_extraction.text import TfidfVectorizer
from sklearn.metrics.pairwise import cosine_similarity

BACKEND_URL = os.environ.get("BACKEND_API_URL", "https://huriosrally-backend-42j9.onrender.com").rstrip("/")
VIGENCIA_SEG = 60
SIMILITUD_MINIMA = 0.30


def _normalizar(texto: str) -> list[str]:
    t = unicodedata.normalize("NFKD", (texto or "").lower())
    t = "".join(c for c in t if not unicodedata.combining(c))
    return re.findall(r"[a-z0-9]+", t)


def _raiz(palabra: str) -> str:
    """Iguala singular y plural: amortiguador(es), bujía(s), aceite(s), pistón/pistones."""
    if len(palabra) > 3 and palabra.endswith("s"):
        palabra = palabra[:-1]
    if len(palabra) > 3 and palabra.endswith("e"):
        palabra = palabra[:-1]
    return palabra


def _raices(texto: str) -> set[str]:
    return {_raiz(p) for p in _normalizar(texto)}


GENERICAS = _raices(
    "bajaj torito tvs king pulsar discover honda re fl 4t kit completo completa original para con moto "
    "mototaxi motocicleta lineal juego par delantero delantera trasero trasera posterior reforzado "
    "reforzada universal de del la el y en"
)
# Palabras frecuentes de los clientes que nunca deben "corregirse" a un repuesto
COMUNES = set(_normalizar(
    "hola buenas buenos noches tardes dias gracias favor porfa amigo jefe maestro senor tienes tienen tiene "
    "cuanto cuesta cuestan precio stock quiero quisiera necesito busco vendo venden compro comprar algo "
    "como cual donde cuando esta estan este esto ese esa sale salen hay para pero tambien ahorita ahora "
    "mucho poco nuevo usada usado modelo marca repuesto repuestos pieza piezas pedido pago pague envio "
    "tienda abren hora horario sirve calza prende anda bota humo fuerza llego listo cotizar cotizacion "
    "diferencia lleva pasador estado cambia canta curso"
))
# Expresión del cliente -> palabras que usan los nombres del catálogo
SINONIMOS = {
    "frenar": "zapatas pastillas", "frena": "zapatas pastillas", "frenado": "zapatas pastillas",
    "chispa": "bujia cdi", "foco": "faro foco", "neumatico": "neumatico llanta", "llanta": "llanta neumatico",
    "lubricante": "lubricante aceite", "pila": "bateria", "acumulador": "bateria",
    "muelle": "resortes", "clutch": "embrague", "cloche": "embrague", "amortiguacion": "amortiguador",
    "retrovisor": "retrovisor espejo", "espejo": "espejo retrovisor", "bobina": "bobina estator magneto",
}
SINONIMOS = {_raiz(clave): _raices(valor) for clave, valor in SINONIMOS.items()}
_cache = {"hasta": 0.0, "productos": []}
_indice = {"clave": None}


def _distancia(a: str, b: str) -> int:
    """Letras cambiadas, sobrantes, faltantes o intercambiadas entre dos palabras."""
    filas = [[max(i, j) if not i or not j else 0 for j in range(len(b) + 1)] for i in range(len(a) + 1)]
    for i in range(1, len(a) + 1):
        for j in range(1, len(b) + 1):
            filas[i][j] = min(filas[i - 1][j] + 1, filas[i][j - 1] + 1,
                              filas[i - 1][j - 1] + (a[i - 1] != b[j - 1]))
            if i > 1 and j > 1 and a[i - 1] == b[j - 2] and a[i - 2] == b[j - 1]:
                filas[i][j] = min(filas[i][j], filas[i - 2][j - 2] + 1)
    return filas[-1][-1]


def _corrector(vocabulario: list[str]):
    """Índice TF-IDF de fragmentos de letras sobre las palabras del catálogo."""
    clave = tuple(vocabulario)
    if _indice["clave"] != clave:
        vectorizador = TfidfVectorizer(analyzer="char_wb", ngram_range=(2, 3))
        _indice.update(clave=clave, vectorizador=vectorizador, matriz=vectorizador.fit_transform(vocabulario))
    return _indice


def _corregir(palabra: str, vocabulario: list[str]) -> str:
    """Devuelve la palabra del catálogo (o sinónimo) más parecida, o la misma si ninguna lo es."""
    if len(palabra) < 5 or not palabra.isalpha() or palabra in COMUNES or not vocabulario:
        return palabra
    indice = _corrector(vocabulario)
    similitudes = cosine_similarity(indice["vectorizador"].transform([palabra]), indice["matriz"])[0]
    # Entre las palabras parecidas solo se acepta un error de tipeo (dos si la palabra es larga),
    # para no convertir "estado" en "estator" ni "comprobante" en "compresor"
    errores = 2 if len(palabra) >= 10 else 1
    for i in similitudes.argsort()[::-1][:5]:
        candidata = vocabulario[int(i)]
        if (similitudes[i] >= SIMILITUD_MINIMA and candidata[0] == palabra[0]
                and _distancia(palabra, candidata) <= errores):
            return candidata
    return palabra


def interpretar(texto: str, productos: list[dict]) -> tuple[set[str], set[str]]:
    """Separa la consulta en palabras escritas (ya corregidas) y palabras añadidas por sinónimos."""
    vocabulario = sorted(
        {p for producto in productos for p in _normalizar(producto.get("name", ""))
         if len(p) >= 4 and p.isalpha() and _raiz(p) not in GENERICAS}
        | {p for p in ("frenar", "chispa", "lubricante", "acumulador", "retrovisor", "neumatico")}
    )
    conocidas = {_raiz(p) for p in vocabulario} | GENERICAS | set(SINONIMOS)
    directas = set()
    for palabra in _normalizar(texto):
        if _raiz(palabra) not in conocidas:
            palabra = _corregir(palabra, vocabulario)
        directas.add(_raiz(palabra))
    # "maestro" suele ser un trato al vendedor; solo es repuesto en "cilindro/bomba maestro"
    if not re.search(r"\b(cilindro|bomba)\s+maestro\b", (texto or "").lower()):
        directas.discard(_raiz("maestro"))
    ampliadas = set().union(*(SINONIMOS.get(p, set()) for p in directas)) - directas
    return directas, ampliadas


def obtener_productos() -> list[dict]:
    if time.time() < _cache["hasta"]:
        return _cache["productos"]
    try:
        with urllib.request.urlopen(f"{BACKEND_URL}/products", timeout=5) as respuesta:
            _cache["productos"] = json.loads(respuesta.read().decode("utf-8"))
        _cache["hasta"] = time.time() + VIGENCIA_SEG
    except Exception as error:
        print(f"[catalogo] No se pudo consultar el backend: {error}")
        _cache["hasta"] = time.time() + 10
    return _cache["productos"]


def buscar(texto: str, limite: int = 3) -> list[dict]:
    productos = obtener_productos()
    directas, ampliadas = interpretar(texto, productos)
    puntuados = []
    for p in productos:
        nombre = _raices(p.get("name", ""))
        propias = nombre - GENERICAS
        claves, por_sinonimo = directas & propias, ampliadas & propias
        if not claves and not por_sinonimo:
            continue
        # Pesa más cuando el nombre empieza por lo pedido ("Llanta ..." antes que "Palancas de llantas")
        principal = _raiz((_normalizar(p.get("name", "")) or [""])[0]) in claves | por_sinonimo
        puntos = (10 * len(claves) + 7 * len(por_sinonimo) + len(directas & nombre & GENERICAS) + 3 * principal
                  - 0.1 * len(nombre) + (0.5 if (p.get("stock") or 0) > 0 else -5))
        puntuados.append((puntos, p))
    puntuados.sort(key=lambda x: -x[0])
    return [{"id": p["id"], "nombre": p["name"], "categoria": p.get("category") or "",
             "precio_soles": float(p.get("price") or 0), "stock_disponible": int(p.get("stock") or 0)}
            for _, p in puntuados[:limite]]
