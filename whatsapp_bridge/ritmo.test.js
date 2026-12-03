const test = require("node:test");
const assert = require("node:assert");
const { ESPERA_MIN_MS, ESPERA_MAX_MS, esperaAleatoria, pausar, crearColaPorChat } = require("./ritmo");

test("la espera queda dentro del rango", () => {
  assert.strictEqual(esperaAleatoria(() => 0), ESPERA_MIN_MS);
  assert.strictEqual(esperaAleatoria(() => 1), ESPERA_MAX_MS);
});

test("un mismo chat responde en orden y otros chats no esperan", async () => {
  const encolar = crearColaPorChat();
  const orden = [];
  const tarea = (nombre, ms) => async () => {
    await pausar(ms);
    orden.push(nombre);
  };
  await Promise.all([
    encolar("a", tarea("a1", 40)),
    encolar("a", tarea("a2", 1)),
    encolar("b", tarea("b1", 5)),
  ]);
  assert.deepStrictEqual(orden, ["b1", "a1", "a2"]);
});
