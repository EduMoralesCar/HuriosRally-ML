/**
 * Conversación de venta por WhatsApp, sin LLM: el modelo detecta la intención,
 * el bot ofrece opciones numeradas del catálogo real, pregunta la cantidad y
 * entrega un enlace al carrito para pagar en la web.
 *
 * El chat no cobra, no confirma pagos y no inventa precios ni pedidos.
 */
const CATALOGO_VIGENCIA_MS = 60 * 1000;
const POR_PAGINA = 6;

const CATEGORIAS = {
  1: { nombre: "Motor y Cilindros", claves: ["Motor"] },
  2: { nombre: "Frenos y Zapatas", claves: ["Frenos"] },
  3: { nombre: "Transmisión y Embrague", claves: ["Transmisión"] },
  4: { nombre: "Suspensión y Dirección", claves: ["Suspensión", "Chasis"] },
  5: { nombre: "Sistema Eléctrico", claves: ["Eléctrico"] },
  6: {
    nombre: "Llantas, Aceites y Accesorios",
    claves: ["Neumáticos", "Lubricantes", "Accesorios", "Filtros", "Carrocería"],
  },
};

const PREGUNTAS = {
  1: {
    titulo: "Cilindro para Torito Bajaj 4T",
    texto: "La compatibilidad del cilindro depende de la versión y el año del motor.",
    buscar: ["cilindro completo torito"],
  },
  2: {
    titulo: "Discos de embrague para trabajo pesado",
    texto: "Para carga y pendientes conviene revisar discos y separadores en conjunto.",
    buscar: ["embrague torito"],
  },
  3: {
    titulo: "Zapatas de freno y bomba",
    texto: "Si el pedal se va al fondo o pierde presión, hay que revisar zapatas y bomba de freno.",
    buscar: ["zapatas torito", "cilindro maestro"],
  },
  4: {
    titulo: "Falla eléctrica: estator o CDI",
    texto: "Batería que se descarga suele apuntar a estator o regulador; falta de chispa, al CDI.",
    buscar: ["estator", "cdi"],
  },
  5: {
    titulo: "Amortiguador delantero Torito",
    texto: "El amortiguador delantero se elige según el modelo de la mototaxi.",
    buscar: ["amortiguador delantero torito"],
  },
};

const normalizar = (t) =>
  String(t || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

const soles = (n) => `S/ ${Number(n).toFixed(2)}`;

const OTRA = "*0.* Tengo otra consulta";
const SALUDO = "¡Hola! 👋 Gracias por escribir a Hurios Rally.\n¿En qué podemos ayudarte?";
const conOtra = (texto) => `${texto}\n\n${OTRA}`;
const lista = (opciones) => Object.entries(opciones).map(([n, t]) => `*${n}.* ${t}`).join("\n");

// El menú no se ofrece en ningún mensaje; solo aparece si el cliente escribe "menu"
function menuPrincipal() {
  const opciones = {
    1: "Cotizar repuestos por categoría",
    2: "Consultas técnicas frecuentes",
    3: "Estado de mis pedidos",
    4: "Hablar con un asesor",
  };
  return conOtra(`*Menú de Hurios Rally*\n\n${lista(opciones)}`);
}

function menuCategorias() {
  const opciones = Object.fromEntries(Object.entries(CATEGORIAS).map(([n, c]) => [n, c.nombre]));
  return conOtra(`*Elige una categoría*\n\n${lista(opciones)}`);
}

function menuPreguntas() {
  const opciones = Object.fromEntries(Object.entries(PREGUNTAS).map(([n, p]) => [n, p.titulo]));
  opciones[6] = "Escribir otra consulta";
  return conOtra(`*Consultas técnicas frecuentes*\n\n${lista(opciones)}`);
}

function crearAsistente({ backendUrl, webUrl, clasificar, estado, obtener = fetch, ahora = Date.now }) {
  const sesiones = new Map();
  const web = webUrl.replace(/\/+$/, "");
  let catalogo = { hasta: 0, productos: [] };

  async function productos() {
    if (ahora() < catalogo.hasta) return catalogo.productos;
    try {
      const res = await obtener(`${backendUrl}/products`, { signal: AbortSignal.timeout(8000) });
      if (res.ok) {
        const lista = await res.json();
        catalogo = {
          hasta: ahora() + CATALOGO_VIGENCIA_MS,
          productos: lista.map((p) => ({
            id: p.id,
            nombre: p.name,
            categoria: p.category || "",
            precio_soles: Number(p.price || 0),
            stock_disponible: Number(p.stock || 0),
          })),
        };
      }
    } catch (err) {
      console.warn("[WA-Bridge] No se pudo consultar el catálogo:", err.message);
    }
    return catalogo.productos;
  }

  function derivar(sesion) {
    sesion.estado = "LIBRE";
    estado.pausar(sesion.cliente, "CLIENTE");
  }

  function ofrecer(sesion, productosLista, encabezado, aviso = "", extra = "") {
    sesion.estado = "OPCIONES";
    sesion.opciones = productosLista;
    const lineas = productosLista.map(
      (p, i) => `*${i + 1}.* ${p.nombre}\n      ${soles(p.precio_soles)}  ·  ${p.stock_disponible} disponibles`,
    );
    const opciones = [`*${productosLista.length + 1}.* Hablar con un asesor`, extra, OTRA].filter(Boolean);
    return [encabezado, lineas.join("\n\n"), opciones.join("\n"), aviso, "_Responde con el número de tu opción._"]
      .filter(Boolean)
      .join("\n\n");
  }

  async function paginaCategoria(sesion) {
    const cat = CATEGORIAS[sesion.categoria];
    const disponibles = (await productos()).filter(
      (p) => cat.claves.includes(p.categoria) && p.stock_disponible > 0,
    );
    if (!disponibles.length) {
      sesion.estado = "LIBRE";
      return conOtra("Ahora mismo no puedo mostrar esa categoría. Escribe el repuesto que buscas.");
    }
    if (sesion.pagina * POR_PAGINA >= disponibles.length) sesion.pagina = 0;
    const inicio = sesion.pagina * POR_PAGINA;
    const respuesta = ofrecer(
      sesion,
      disponibles.slice(inicio, inicio + POR_PAGINA),
      `*${cat.nombre}* (${inicio + 1}–${Math.min(inicio + POR_PAGINA, disponibles.length)} de ${disponibles.length})`,
      "",
      disponibles.length > POR_PAGINA ? "Escribe *más* para ver otros" : "",
    );
    sesion.estado = "CATEGORIA";
    return respuesta;
  }

  function resumenCarrito(sesion) {
    const total = sesion.carrito.reduce((s, i) => s + i.cantidad * i.producto.precio_soles, 0);
    const lineas = sesion.carrito.map(
      (i) => `• ${i.cantidad} × ${i.producto.nombre} — ${soles(i.cantidad * i.producto.precio_soles)}`,
    );
    return { total, texto: `${lineas.join("\n")}\n\n*Total: ${soles(total)}*` };
  }

  function enviarEnlace(sesion) {
    const { total, texto } = resumenCarrito(sesion);
    const items = sesion.carrito.map((i) => `${i.producto.id}:${i.cantidad}`).join(",");
    const ref = `${ahora().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const enlace = `${web}/cart?items=${items}&ref=${ref}`;
    const respuesta = conOtra(
      `*Tu carrito está listo* 🛒\n\n${texto}\n\n👉 Completa tu compra aquí:\n${enlace}\n\n` +
        "_Al abrirlo, estos productos se suman a tu carrito. Inicia sesión y paga en la web._",
    );
    estado.registrarEnlace({
      ref,
      chatId: sesion.cliente,
      monto: total,
      items: sesion.carrito.map((i) => ({ id: i.producto.id, nombre: i.producto.nombre, cantidad: i.cantidad })),
    });
    sesion.carrito = [];
    sesion.estado = "LIBRE";
    return respuesta;
  }

  function pedirAsesor(sesion, respuesta) {
    derivar(sesion);
    return respuesta;
  }

  const textoAsesor = conOtra(
    "Te comunicamos con un asesor de Hurios Rally. Escribe aquí tu consulta y te responderá por este chat.",
  );

  const textoPedidos = conOtra(
    `*Tus pedidos*\n\n👉 Revisa su estado iniciando sesión aquí:\n${web}/my-orders\n\n` +
      "Si necesitas ayuda con un pedido o un pago, escribe *asesor*.",
  );

  function elegirProducto(sesion, producto) {
    const yaLleva = sesion.carrito.find((i) => i.producto.id === producto.id)?.cantidad || 0;
    const disponible = producto.stock_disponible - yaLleva;
    if (disponible <= 0) {
      sesion.estado = "CARRITO";
      return `Ya tienes todo el stock disponible de ese producto.\n\n${opcionesCarrito(sesion)}`;
    }
    sesion.estado = "CANTIDAD";
    sesion.producto = producto;
    sesion.disponible = disponible;
    return conOtra(
      `*${producto.nombre}*\n${soles(producto.precio_soles)}\n\n¿Cuántas unidades quieres?\n_Disponibles: ${disponible}_`,
    );
  }

  function opcionesCarrito(sesion) {
    const opciones = { 1: "Pagar en la web", 2: "Agregar otro repuesto", 3: "Vaciar pedido" };
    return conOtra(`*Tu pedido* 🛒\n\n${resumenCarrito(sesion).texto}\n\n${lista(opciones)}`);
  }

  function otraConsulta(sesion) {
    sesion.estado = "LIBRE";
    const pendiente = sesion.carrito.length
      ? "\n\n_Tu pedido sigue guardado. Escribe *pagar* cuando quieras el enlace._"
      : "";
    return `Claro, ¿en qué más podemos ayudarte?${pendiente}`;
  }

  function leerCantidad(limpio) {
    const palabras = { un: 1, uno: 1, una: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5 };
    if (palabras[limpio]) return palabras[limpio];
    const m = limpio.match(/^(?:quiero |dame |llevo |solo )?(\d{1,4})(?: unidades| unidad| und)?$/);
    return m ? Number(m[1]) : null;
  }

  /** Lo que el modelo (o el filtro previo) recibió y devolvió, para mostrarlo en el panel. */
  const analizar = (r) => ({
    via: r.modo_operacion === "FILTRO_PREVIO" ? "FILTRO" : "MODELO",
    intencion: r.intencion_predicha,
    confianza: r.confianza_modelo,
    probabilidades: r.probabilidades || {},
    texto_modelo: r.texto_normalizado,
    modelo: r.modelo_utilizado,
    version: r.version_modelo,
    modo: r.modo_operacion,
    umbral: r.umbral_aplicado,
    requiere_humano: Boolean(r.requiere_derivacion_humana),
    fuera_horario: Boolean(r.es_fuera_horario),
    productos: (r.productos_sugeridos_supabase || []).map((p) => `${p.nombre} — ${soles(p.precio_soles)}`),
  });

  async function textoLibre(sesion, texto) {
    let r;
    try {
      r = await clasificar(texto);
    } catch (err) {
      console.warn("[WA-Bridge] Clasificador no disponible:", err.message);
      sesion.analisis = { via: "ERROR" };
      return pedirAsesor(sesion, conOtra("Recibimos tu mensaje. Un asesor te responderá por este chat."));
    }
    sesion.analisis = analizar(r);
    const intencion = r.intencion_predicha;
    const hallados = (r.productos_sugeridos_supabase || []).filter((p) => p.stock_disponible > 0);
    let respuesta;
    if (intencion === "SALUDO") {
      sesion.estado = "LIBRE";
      respuesta = r.respuesta_automatica_bot;
    } else if (intencion === "ASESOR") {
      derivar(sesion);
      respuesta = conOtra(r.respuesta_automatica_bot);
    } else if (intencion === "ESTADO_PEDIDO") {
      sesion.estado = "LIBRE";
      respuesta = textoPedidos;
    } else if (intencion === "SPAM") {
      sesion.estado = "LIBRE";
      respuesta = conOtra(
        r.requiere_derivacion_humana
          ? "Recibimos tu mensaje y un asesor lo revisará. Si buscas un repuesto, escríbelo aquí."
          : "En Hurios Rally atendemos repuestos para mototaxis y motos lineales. ¿Qué repuesto buscas?",
      );
    } else if (hallados.length) {
      const tecnica = intencion === "CONSULTA_TECNICA";
      respuesta = ofrecer(
        sesion,
        hallados,
        tecnica ? "*Piezas relacionadas con tu consulta* 🔎" : "*Esto encontramos para ti* 🔎",
        tecnica ? "_Antes de comprar, confirma la compatibilidad con un asesor indicando modelo y año._" : "",
      );
    } else {
      sesion.estado = "LIBRE";
      respuesta = conOtra(
        "¿Qué repuesto necesitas y para qué modelo y año de vehículo?\n\nSi prefieres, escribe *asesor*.",
      );
    }
    return respuesta;
  }

  const esOtraConsulta = (limpio) => limpio === "0" || limpio.includes("otra consulta");
  const esOpcion = (limpio) =>
    /^\d{1,4}$/.test(limpio) || ["menu", "inicio", "mas", "pagar", "carrito"].includes(limpio) || esOtraConsulta(limpio);

  /** Clasifica sin responder, para etiquetar en el panel lo que llega en pausa o fuera de horario. */
  async function etiquetar(limpio, texto, tieneImagen) {
    if (tieneImagen) return { via: "IMAGEN" };
    if (esOpcion(limpio)) return { via: "OPCION" };
    try {
      return analizar(await clasificar(texto));
    } catch (_) {
      return { via: "ERROR" };
    }
  }

  /** Devuelve el texto a enviar, o null si el bot debe quedarse callado. */
  async function manejar(cliente, info, texto, tieneImagen = false) {
    const chat = estado.chat(cliente, info);
    const limpio = normalizar(texto);
    const anotar = (analisis, respuesta) => {
      estado.agregarMensaje(cliente, "CLIENTE", tieneImagen ? "[Imagen]" : texto, analisis);
      if (respuesta) estado.agregarMensaje(cliente, "BOT", respuesta);
      return respuesta;
    };

    if (estado.estaPausado(cliente)) {
      // El cliente solo puede salir de la pausa que él mismo pidió, nunca de la de una persona
      if (!(chat.origenPausa === "CLIENTE" && esOtraConsulta(limpio))) {
        return anotar(await etiquetar(limpio, texto, tieneImagen), null);
      }
      estado.reactivar(cliente);
    }
    // Fuera de horario el bot no responde; el mensaje queda etiquetado en el panel
    if (!estado.abierto()) return anotar(await etiquetar(limpio, texto, tieneImagen), null);

    const sesion = sesiones.get(cliente) || { estado: "LIBRE", carrito: [] };
    sesiones.set(cliente, sesion);
    sesion.cliente = cliente;
    sesion.analisis = { via: tieneImagen ? "IMAGEN" : "OPCION" };
    const respuesta = await procesar(sesion, texto, limpio, tieneImagen);
    return anotar(sesion.analisis, respuesta);
  }

  async function procesar(sesion, texto, limpio, tieneImagen) {
    const numero = /^\d{1,2}$/.test(limpio) ? Number(limpio) : null;

    // "Tengo otra consulta" devuelve el chat al inicio, incluso desde la pausa del asesor
    if (esOtraConsulta(limpio)) return otraConsulta(sesion);
    if (limpio.includes("vengo desde la web de hurios")) {
      sesion.estado = "LIBRE";
      return SALUDO;
    }
    if (limpio === "menu" || limpio === "inicio") {
      sesion.estado = "MENU";
      return menuPrincipal();
    }
    if (tieneImagen) {
      derivar(sesion);
      const respuesta = conOtra(
        "Recibimos tu imagen. Este chat no confirma pagos: un asesor la revisará y te responderá.",
      );
      return respuesta;
    }

    if (sesion.carrito.length && (limpio === "pagar" || limpio === "carrito")) return enviarEnlace(sesion);
    if (["yape", "plin", "tarjeta", "pagar"].includes(limpio)) {
      return conOtra("El pago se hace en la web, al finalizar tu carrito. ¿Qué repuesto buscas?");
    }

    if (sesion.estado === "CANTIDAD") {
      const cantidad = leerCantidad(limpio);
      if (cantidad !== null) {
        if (cantidad < 1 || cantidad > sesion.disponible) {
          return conOtra(`Escribe una cantidad entre 1 y ${sesion.disponible}.`);
        }
        const existente = sesion.carrito.find((i) => i.producto.id === sesion.producto.id);
        if (existente) existente.cantidad += cantidad;
        else sesion.carrito.push({ producto: sesion.producto, cantidad });
        sesion.estado = "CARRITO";
        return opcionesCarrito(sesion);
      }
    }

    if (sesion.estado === "CARRITO" && numero !== null) {
      if (numero === 1) return enviarEnlace(sesion);
      if (numero === 2) {
        sesion.estado = "LIBRE";
        return conOtra("Escribe el repuesto que quieres agregar.");
      }
      if (numero === 3) {
        sesion.carrito = [];
        sesion.estado = "LIBRE";
        return conOtra("Vacié tu pedido. ¿Qué repuesto buscas?");
      }
      return opcionesCarrito(sesion);
    }

    if (sesion.estado === "CATEGORIA" && limpio === "mas") {
      sesion.pagina += 1;
      return paginaCategoria(sesion);
    }
    if ((sesion.estado === "OPCIONES" || sesion.estado === "CATEGORIA") && numero !== null && numero > 0) {
      if (numero <= sesion.opciones.length) return elegirProducto(sesion, sesion.opciones[numero - 1]);
      if (numero === sesion.opciones.length + 1) {
        return pedirAsesor(sesion, textoAsesor);
      }
      return conOtra("Ese número no está en la lista. Elige una de las opciones.");
    }

    if (sesion.estado === "CATEGORIAS" && CATEGORIAS[numero]) {
      sesion.categoria = numero;
      sesion.pagina = 0;
      return paginaCategoria(sesion);
    }
    if (sesion.estado === "PREGUNTAS" && numero !== null) {
      if (numero === 6) {
        sesion.estado = "LIBRE";
        return conOtra("Escribe tu consulta indicando el repuesto y el modelo de tu vehículo.");
      }
      const pregunta = PREGUNTAS[numero];
      if (pregunta) {
        const todos = await productos();
        const relacionados = pregunta.buscar
          .flatMap((frase) =>
            todos
              .filter((p) => p.stock_disponible > 0 && frase.split(" ").every((w) => normalizar(p.nombre).includes(w)))
              .slice(0, 2),
          );
        const encabezado = `*${pregunta.titulo}*\n${pregunta.texto}\nUn asesor puede confirmar la compatibilidad.`;
        if (relacionados.length) {
              return ofrecer(sesion, relacionados, encabezado);
        }
        sesion.estado = "LIBRE";
        return conOtra(`${encabezado}\n\nEscribe *asesor* para consultarlo.`);
      }
    }
    if (sesion.estado === "MENU" && numero !== null) {
      if (numero === 1) {
        sesion.estado = "CATEGORIAS";
        return menuCategorias();
      }
      if (numero === 2) {
        sesion.estado = "PREGUNTAS";
        return menuPreguntas();
      }
      if (numero === 3) return textoPedidos;
      if (numero === 4) return pedirAsesor(sesion, textoAsesor);
    }
    if (numero !== null) return conOtra("¿En qué podemos ayudarte? Escribe el repuesto que buscas.");

    return textoLibre(sesion, texto);
  }

  return { manejar };
}

module.exports = { crearAsistente };
