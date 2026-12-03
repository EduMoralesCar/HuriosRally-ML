// Pruebas de la conversación de venta y del estado del bot, sin WhatsApp ni red. Ejecutar: node --test
const test = require("node:test");
const assert = require("node:assert");
const { crearAsistente } = require("./ventas");
const { REACTIVACION_MS, crearEstado, dentroDeHorario } = require("./estado");

const CATALOGO = [
  { id: 270, name: "Amortiguador Delantero Torito Bajaj", price: 130, stock: 13, category: "Suspensión" },
  { id: 272, name: "Resortes de Amortiguador Torito Juego", price: 40, stock: 50, category: "Suspensión" },
  { id: 300, name: "Zapatas Torito Posterior", price: 28, stock: 0, category: "Frenos" },
];
const comoSugerido = (p) => ({ id: p.id, nombre: p.name, categoria: p.category, precio_soles: p.price, stock_disponible: p.stock });
const CHAT = "51900000000@s.whatsapp.net";

function montar(respuestas = {}) {
  let reloj = Date.UTC(2026, 11, 3, 15); // 10:00 en Lima
  const ahora = () => reloj;
  const estado = crearEstado({ ahora });
  const clasificadas = [];
  const bot = crearAsistente({
    backendUrl: "http://backend",
    webUrl: "http://web/",
    ahora,
    estado,
    obtener: async () => ({ ok: true, json: async () => CATALOGO }),
    clasificar: async (texto) => {
      clasificadas.push(texto);
      return {
        texto_normalizado: texto.toLowerCase(),
        intencion_predicha: "COTIZACION",
        confianza_modelo: 0.98,
        probabilidades: { COTIZACION: 0.98 },
        productos_sugeridos_supabase: [comoSugerido(CATALOGO[0]), comoSugerido(CATALOGO[1])],
        respuesta_automatica_bot: "respuesta del servicio",
        ...respuestas[texto],
      };
    },
  });
  return {
    estado,
    clasificadas,
    decir: (t, imagen) => bot.manejar(CHAT, { nombre: "Ana", telefono: "51900000000" }, t, imagen),
    avanzar: (ms) => (reloj += ms),
    mensajes: () => estado.chat(CHAT).mensajes,
  };
}

test("consulta -> opción -> cantidad -> enlace, y el enlace queda registrado", async () => {
  const c = montar();
  assert.match(await c.decir("cuanto el amortiguador"), /\*1\.\* Amortiguador Delantero[^\n]*\n\s+S\/ 130\.00/);
  assert.match(await c.decir("1"), /Cuántas unidades/);
  assert.match(await c.decir("99"), /entre 1 y 13/);
  assert.match(await c.decir("2"), /Total: S\/ 260\.00/);
  assert.match(await c.decir("1"), /\nhttp:\/\/web\/cart\?items=270:2&ref=\w+\n/);
  const [enlace] = c.estado.panel().enlaces;
  assert.deepStrictEqual([enlace.chatId, enlace.monto, enlace.items[0].cantidad], [CHAT, 260, 2]);
  assert.deepStrictEqual(c.clasificadas, ["cuanto el amortiguador"]);
});

test("un solo chat por cliente con cada mensaje etiquetado", async () => {
  const c = montar();
  await c.decir("cuanto el amortiguador");
  await c.decir("1");
  const chats = c.estado.panel().chats;
  assert.strictEqual(chats.length, 1);
  assert.strictEqual(chats[0].telefono, "51900000000");
  const [consulta, , opcion] = c.mensajes();
  assert.deepStrictEqual(
    [consulta.analisis.via, consulta.analisis.intencion, consulta.analisis.confianza, consulta.analisis.texto_modelo],
    ["MODELO", "COTIZACION", 0.98, "cuanto el amortiguador"],
  );
  assert.strictEqual(opcion.analisis.via, "OPCION");
});

test("agrega varios productos y no supera el stock", async () => {
  const c = montar();
  for (const t of ["amortiguador", "1", "13", "2", "resortes"]) await c.decir(t);
  assert.match(await c.decir("1"), /todo el stock/);
  for (const t of ["2", "resortes otra vez", "2", "dos"]) await c.decir(t);
  assert.match(await c.decir("pagar"), /items=270:13,272:2&/);
});

test("asesor pedido por el cliente: silencio, vuelve a los 10 minutos o con 0", async () => {
  const c = montar();
  await c.decir("menu");
  assert.match(await c.decir("4"), /asesor/);
  assert.strictEqual(await c.decir("mi nombre es Ana"), null);
  assert.strictEqual(c.mensajes().at(-1).analisis.via, "MODELO");
  assert.match(await c.decir("0"), /en qué más/);
  await c.decir("menu");
  await c.decir("4");
  c.avanzar(REACTIVACION_MS + 1);
  assert.match(await c.decir("amortiguador"), /encontramos/);
});

test("si respondes desde el teléfono el bot se pausa, reinicia los 10 minutos y el cliente no lo quita", async () => {
  const c = montar();
  await c.decir("amortiguador");
  c.estado.mensajeAsesor(CHAT, "Hola, te ayudo yo");
  assert.strictEqual(await c.decir("0"), null);
  c.avanzar(REACTIVACION_MS - 1000);
  c.estado.mensajeAsesor(CHAT, "Sigo aquí");
  c.avanzar(5000);
  assert.strictEqual(await c.decir("gracias"), null);
  c.avanzar(REACTIVACION_MS);
  assert.ok(await c.decir("amortiguador"));
});

test("pausa manual desde el panel: no vuelve sola hasta reactivarla", async () => {
  const c = montar();
  await c.decir("amortiguador");
  c.estado.definirReactivacion(CHAT, "MANUAL");
  c.estado.pausar(CHAT, "PANEL");
  c.avanzar(24 * 60 * 60 * 1000);
  assert.strictEqual(await c.decir("amortiguador"), null);
  c.estado.reactivar(CHAT);
  assert.ok(await c.decir("amortiguador"));
});

test("fuera de horario no responde, pero etiqueta los mensajes", async () => {
  const c = montar();
  c.estado.definirConfig({ siempre: false, inicio: "14:00", fin: "18:00" });
  assert.strictEqual(await c.decir("amortiguador"), null);
  assert.strictEqual(await c.decir("hay alguien"), null);
  assert.strictEqual(c.mensajes().at(-1).analisis.via, "MODELO");
  c.avanzar(5 * 60 * 60 * 1000); // 15:00 en Lima
  assert.match(await c.decir("amortiguador"), /encontramos/);
});

test("el horario usa la hora de Lima y admite cruzar la medianoche", () => {
  const noche = { siempre: false, inicio: "20:00", fin: "06:00" };
  assert.ok(dentroDeHorario(noche, new Date(Date.UTC(2026, 11, 3, 3)))); // 22:00 Lima
  assert.ok(!dentroDeHorario(noche, new Date(Date.UTC(2026, 11, 3, 15)))); // 10:00 Lima
  assert.throws(() => crearEstado().definirConfig({ siempre: false, inicio: "25:00", fin: "06:00" }));
});

test("una imagen nunca confirma un pago", async () => {
  const c = montar();
  const r = await c.decir("[CAPTURA_DE_PAGO_ENVIADA]", true);
  assert.match(r, /no confirma pagos/);
  assert.strictEqual(await c.decir("ya pagué"), null);
});

test("estado de pedido entrega el enlace; sin robot, menú ofrecido ni datos de pago", async () => {
  const c = montar({ "donde esta mi pedido": { intencion_predicha: "ESTADO_PEDIDO" } });
  const textos = [await c.decir("donde esta mi pedido"), await c.decir("yape"), await c.decir("amortiguador"), await c.decir("0")];
  assert.match(textos[0], /http:\/\/web\/my-orders/);
  assert.doesNotMatch(textos.join("\n"), /🤖|men[uú]|PED-|BCP|BBVA|937 ?395/i);
});
