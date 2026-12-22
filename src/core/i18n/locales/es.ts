import { choices, sameNames } from "../format.js"
import type { LocaleCopy } from "./types.js"

export const es = {
  weatherFooter: { valid: "Pronóstico válido", retrieved: "obtenidos", source: "Fuente", place: "Lugar" },
  memoryProvenance: { savedBy: name => `(guardado por ${name})`, source: name => `; fuente: ${name}`, unknown: "(procedencia desconocida)" },
  comparisonHeading: (compared, reference) => `${compared} comparado con ${reference}`,
  interaction: {
    project: "Estoy hecho con ChatLasso, un asistente de chat escrito en TypeScript que se ejecuta en Node.js y usa Effect. Código fuente:",
    help: name => `Escribe @${name} en este grupo. Prueba «@${name} resume la última semana». Puedes preguntar por el chat, conversar sin consultar el historial o pedirme que guarde, recuerde u olvide una nota. Las notas se comparten aquí; para borrar una tuya, repite el texto exacto.`,
    clarify:"¿Puedes aclarar a qué te refieres?",
    weatherUnavailable:"El servicio o planificador del tiempo no está disponible.", weatherFailed:"La respuesta meteorológica no está disponible temporalmente; inténtalo más tarde.", weatherClarify:"¿A qué ciudad o pronóstico te refieres?", weatherCity:"¿Qué ciudad consulto?", weatherCityCountry: country => `¿Qué ciudad de ${country}?`, weatherChoices: places => `¿Qué lugar? Responde con un número:\n${places.map((p,i) => `${i+1}. ${p}`).join("\n")}`, weatherLimit:"Ese periodo o esas mediciones meteorológicas no están disponibles.",
    summaryScope: (slot, name, replyIdsGuaranteed) => (slot.missing === "end" ? `Desde el ${slot.start}, ¿hasta qué fecha en UTC (YYYY-MM-DD)?` :
      slot.missing === "start" ? `Para terminar el ${slot.end}, ¿en qué fecha empiezo (UTC, YYYY-MM-DD)?` :
      "¿Cuántos mensajes recientes o qué fechas en UTC quieres que resuma? También puedes indicar «la última semana», por ejemplo.") +
      (replyIdsGuaranteed ? "" : ` Usa Responder si está disponible, o pide a @${name} un nuevo resumen indicando el intervalo completo.`),
    failed:"No pude completar la petición.", unavailable:"Las notas no están disponibles para esta petición.", quotedUnavailable:"No puedo verificar ahora el original archivado, así que no usaré su texto.", quotedLinkUnavailable:"No puedo acceder al contenido de la publicación desde el enlace. Pega el texto o describe la imagen.", quotedTooLarge:"Ese mensaje archivado es demasiado largo para usarlo como contexto de forma segura.", editedNote:"Las ediciones no cambian las notas guardadas; envía un mensaje nuevo.",
    added:"Guardé la nota en esta conversación.", duplicate:"Ya guardaste esa nota aquí.", full:"No caben más notas. Puedes borrar una de las tuyas primero.",
    forgetHint: text => `No borré nada. ¿Querías decir «${text}»? Vuelve a pedir que borre la nota con ese texto exacto.`,
    removed:"Borré la nota exacta.", notOwned:"No encontré ese texto exacto entre tus notas. En un grupo, también puedo borrar una nota sin etiqueta o una nota con nombre solo si confirmo que quien la guardó ya no pertenece al grupo. En un mensaje directo, solo quien la guardó puede borrarla.", noNotes:"No encontré notas guardadas que coincidan."
  },
  reply: {
    summaryTooLarge: "El intervalo es demasiado grande para resumirlo. Prueba con menos mensajes o un periodo más corto.",
    summaryFailed: "No se pudieron obtener o resumir los mensajes. Revisa la configuración e inténtalo de nuevo.",
    summaryNoContent: "Leí los mensajes, pero esta vez no pude escribir un resumen.",
    askTooLarge: "El intervalo es demasiado grande para revisarlo. Prueba con menos mensajes o un periodo más corto.",
    evidenceTooLarge: "Hay demasiados pasajes relevantes para compararlos en una respuesta. Especifica la persona, el hecho o la fecha.", unconfirmed: "No pude confirmar una respuesta con la información disponible.",
    whichRemarks: "No pude identificar a qué comentario te refieres. ¿Puedes citar el mensaje?",
    whichPerson: labels => sameNames(labels) ? "Varias personas usan ese nombre. ¿Puedes citar un mensaje o dar algún detalle?" :
      `¿A qué participante te refieres? Indica uno de estos nombres: ${choices(labels)}`,
    limitedHistory: n => `Solo se incluyen los últimos ${n} mensajes disponibles del periodo; no se buscaron los anteriores.`,
    askFailed: "No pude buscar la respuesta en estos mensajes. Inténtalo de nuevo.",
    unsupported: "Este proveedor de resúmenes no admite preguntas.",
    refused: "No puedo realizar acciones fuera del chat. Solo puedo responder a preguntas sobre la conversación.",
    generalFailed: "No pude ofrecer una respuesta independiente. Inténtalo de nuevo.", generalUnsupported: "Este proveedor no admite preguntas independientes.",
    generalUnknown: "No lo sé con certeza y no puedo comprobarlo en una fuente actual.", generalRefused: "Puedo responder preguntas, pero no abrir archivos, ejecutar comandos ni buscar en Internet.",
    atLimit: n => `Se alcanzó el límite de mensajes (${n}).`, moreTime: "Prueba con un periodo más amplio:", moreMessages: "Prueba con más mensajes:",
    sampleScope: (scanned, shown) => `Se revisaron ${scanned} mensajes accesibles; esta respuesta usa ejemplos de ${shown} mensajes seleccionados, no una comparación exhaustiva.`, exampleInsufficient: "Estos ejemplos seleccionados no bastan para comparar con fiabilidad. ¿Puedes precisar la persona, el hecho o el periodo?"
  },
  grounded: {
    discussionAbsent: count => `Revisé ${count} ${count === 1 ? "mensaje" : "mensajes"} y no encontré ninguna mención de este tema.`,
    missing: (q, count) => `No encontré respuesta a «${q}» en los mensajes que revisé (${count}).`,
    unverified: (q, count) => `No pude confirmar una respuesta a «${q}» con los mensajes que revisé (${count}).`
  },
  summary: { title: "Resumen del chat", included: "Mensajes incluidos", events: "Eventos", people: "Participantes", topics: "Debates", agreement: "Acuerdo", open: "Cuestiones pendientes", empty: "No hay mensajes disponibles en este intervalo." },
  activity: { title: "Participación", messages: "mensajes", topics: "Ejemplos de temas en una muestra de mensajes", other: "Resto", unknown: "Sin remitente identificado", sparse: "sin expresión repetida", example: "p. ej.", unknownName: "Participante sin nombre" },
  quota: { notice: (seconds: number) => `Has alcanzado tu límite temporal. Vuelve a intentarlo en ${seconds} s.` }
} satisfies LocaleCopy
