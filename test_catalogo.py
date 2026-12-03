"""Pruebas de la búsqueda en catálogo. Ejecutar: python -m unittest test_catalogo"""
import time
import unittest

import catalogo

NOMBRES = [
    "Amortiguador Delantero Torito Bajaj", "Amortiguadores Traseros Torito Bajaj Par",
    "Juego de Zapatas de Freno Posterior Torito", "Pastillas de Freno Delanteras Moto Lineal",
    "Bujía NGK C7HSA", "Aceite 20W50 Semisintético 1L", "Faro Delantero Moto Lineal",
    "Cilindro Completo Torito Bajaj 4T", "Cilindro Maestro Bomba de Freno",
]


class CatalogoTest(unittest.TestCase):
    def setUp(self):
        catalogo._cache.update(hasta=time.time() + 600, productos=[
            {"id": i, "name": n, "price": 10, "stock": 5, "category": ""} for i, n in enumerate(NOMBRES)])

    def nombres(self, texto):
        return " | ".join(p["nombre"] for p in catalogo.buscar(texto, 5))

    def test_singular_y_plural(self):
        for t in ("amortiguador", "amortiguadores"):
            self.assertIn("Amortiguador Delantero", self.nombres(t))
            self.assertIn("Amortiguadores Traseros", self.nombres(t))
        self.assertIn("Bujía", self.nombres("bujias"))

    def test_errores_de_tipeo(self):
        self.assertIn("Amortiguador", self.nombres("amortiguadro torito"))
        self.assertIn("Cilindro", self.nombres("tienes cilndro"))
        self.assertIn("Zapatas", self.nombres("zapata de freno"))
        self.assertIn("Aceite", self.nombres("aseite 20w50") + self.nombres("aceitte"))

    def test_sinonimos(self):
        r = self.nombres("necesito algo para frenar")
        self.assertIn("Zapatas", r)
        self.assertIn("Pastillas", r)
        self.assertIn("Bujía", self.nombres("no tiene chispa"))
        self.assertIn("Faro", self.nombres("un foco para mi moto"))

    def test_no_corrige_palabras_correctas(self):
        productos = [{"name": n} for n in ("Estator Torito", "Compresor de Aire", "Sensor Derecho")]
        directas, _ = catalogo.interpretar("estado del despacho y comprobante señorita", productos)
        self.assertFalse(directas & {"estator", "compresor", "sensor", "derecho"})

    def test_no_inventa_coincidencias(self):
        for t in ("hola buenas noches maestro", "gracias amigo", "vendo mi mototaxi usada",
                  "a que hora abren la tienda", "cuanto cuesta", "para mi torito"):
            self.assertEqual(self.nombres(t), "", t)


if __name__ == "__main__":
    unittest.main()
