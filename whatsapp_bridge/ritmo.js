/**
 * Ritmo de respuesta: espera aleatoria con "escribiendo..." antes de enviar y una
 * cola por chat para que las respuestas salgan en el mismo orden que los mensajes.
 */
const ESPERA_MIN_MS = 1500;
const ESPERA_MAX_MS = 4000;

const esperaAleatoria = (azar = Math.random) =>
  Math.round(ESPERA_MIN_MS + azar() * (ESPERA_MAX_MS - ESPERA_MIN_MS));

const pausar = (ms) => new Promise((resolver) => setTimeout(resolver, ms));

function crearColaPorChat() {
  const colas = new Map();
  return function encolar(chat, tarea) {
    const siguiente = (colas.get(chat) || Promise.resolve())
      .then(tarea)
      .catch((err) => console.error("[WA-Bridge] Error procesando mensaje de WhatsApp:", err.message))
      .finally(() => {
        if (colas.get(chat) === siguiente) colas.delete(chat);
      });
    colas.set(chat, siguiente);
    return siguiente;
  };
}

module.exports = { ESPERA_MIN_MS, ESPERA_MAX_MS, esperaAleatoria, pausar, crearColaPorChat };
