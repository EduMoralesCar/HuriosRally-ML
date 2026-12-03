"""Pruebas del filtro previo. Ejecutar: python -m unittest test_filtro"""
import unittest

import pandas as pd

import filtro_previo


class FiltroPrevioTest(unittest.TestCase):
    def test_saludos(self):
        for t in ["hola", "Holaaa!", "Buenas noches", "gracias", "hola, qué tal?", "buenos días"]:
            self.assertEqual((filtro_previo.detectar(t) or [None])[0], "SALUDO", t)

    def test_pide_asesor(self):
        for t in ["quiero hablar con un asesor", "pásame con un humano", "necesito hablar con una persona",
                  "me puedes comunicar con el vendedor?", "asesor", "buenas, quiero que me atienda una persona"]:
            self.assertEqual((filtro_previo.detectar(t) or [None])[0], "ASESOR", t)

    def test_consultas_van_al_modelo(self):
        for t in ["hola cuánto cuesta el aceite", "buenas noches, tienen cilindro para torito?",
                  "no me llegó mi pedido", "tienen faro para moto lineal?", "gracias, ya pagué por yape",
                  "mi moto no prende", "vendo mi mototaxi usada"]:
            self.assertIsNone(filtro_previo.detectar(t), t)

    def test_los_30_reales_van_al_modelo(self):
        datos = pd.read_csv(filtro_previo.BASE / "data" / "dataset_hurios_rally_500.csv")
        for t in datos[datos.origen == "real"].texto_cliente:
            self.assertIsNone(filtro_previo.detectar(t), t)


if __name__ == "__main__":
    unittest.main()
