// RLR · Los avisos a la casa: la ronda diaria del vigilante (un correo y solo
// si hay algo) y el resumen del viernes (sale siempre, con «todo cuadra»).
import { describe, it, expect, vi, afterEach } from "vitest";
import { env } from "cloudflare:test";
import type { Env } from "../src/env";

// El vigilante de verdad tiene sus propias pruebas; aquí solo importa qué
// hace la casa con lo que él contesta: se le pasa uno de mentira.
const ronda = { resultado: { ok: true, avisos: [] as string[], reparado: [] as string[] }, falla: false };
const vigila = async () => {
  if (ronda.falla) throw new Error("Stripe no contestó");
  return ronda.resultado;
};

import { rondaDelVigilante, resumenSemanal } from "../src/index";

const E = { ...(env as unknown as Env), RESEND_API_KEY: "re_prueba" } as Env;
type Correo = { to: string; subject: string; text: string };
function escucharCorreos(): Correo[] {
  const correos: Correo[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    if (String(url).includes("api.resend.com")) correos.push(JSON.parse(String((init as RequestInit).body)) as Correo);
    return new Response("{}", { status: 200 });
  });
  return correos;
}
afterEach(() => { vi.restoreAllMocks(); ronda.resultado = { ok: true, avisos: [], reparado: [] }; ronda.falla = false; });

describe("la ronda diaria del vigilante", () => {
  it("si todo cuadra y no reparó nada, no manda ningún correo", async () => {
    const correos = escucharCorreos();
    await rondaDelVigilante(E, vigila);
    expect(correos).toEqual([]);
  });

  it("si algo no cuadra o tuvo que reparar: un solo correo, al maestro, con todo", async () => {
    const correos = escucharCorreos();
    ronda.resultado = { ok: false, avisos: ["El libro y el saldo de usr_1 difieren por $20.00", "Stripe debe $5.00 más"], reparado: ["Pase repuesto a usr_2"] };
    await rondaDelVigilante(E, vigila);
    expect(correos.length).toBe(1);
    expect(correos[0].to).toBe("maestro@ingenieriadigital.mx");
    expect(correos[0].subject).toContain("2 cosas que no cuadran");
    expect(correos[0].text).toContain("difieren por $20.00");
    expect(correos[0].text).toContain("Pase repuesto a usr_2");

    correos.length = 0;
    ronda.resultado = { ok: true, avisos: [], reparado: ["Recarga pi_1 abonada"] };
    await rondaDelVigilante(E, vigila);
    expect(correos.length).toBe(1);
    expect(correos[0].subject).toContain("reparó 1 cosa");
  });

  it("si el vigilante mismo truena, la casa se entera (con el freno de errores)", async () => {
    const correos = escucharCorreos();
    ronda.falla = true;
    await rondaDelVigilante(E, vigila);
    await rondaDelVigilante(E, vigila);
    expect(correos.length).toBe(1);
    expect(correos[0].subject).toContain("el vigilante no pudo correr");
  });
});

describe("el resumen del viernes", () => {
  it("sale siempre, y cuando todo está bien dice «todo cuadra»", async () => {
    const correos = escucharCorreos();
    await resumenSemanal(E, vigila);
    expect(correos.length).toBe(1);
    expect(correos[0].to).toBe("maestro@ingenieriadigital.mx");
    expect(correos[0].subject).toContain("todo cuadra");
    expect(correos[0].text).toContain("✅ Todo cuadra");
  });

  it("si no cuadra lo dice arriba, y trae los errores de la semana y los links rotos", async () => {
    const correos = escucharCorreos();
    ronda.resultado = { ok: false, avisos: ["Falta el abono de la entrada pass_x"], reparado: [] };
    await E.DB.prepare("INSERT INTO enlaces_rotos (path, veces, ultimo) VALUES ('salaa-que-no-existe', 4, unixepoch())").run();
    await resumenSemanal(E, vigila);
    expect(correos.length).toBe(1);
    expect(correos[0].subject).toContain("hay algo que revisar");
    expect(correos[0].subject).toContain("1 link roto");
    expect(correos[0].text).toContain("Falta el abono de la entrada pass_x");
    expect(correos[0].text).toContain("4× /salaa-que-no-existe");
    // El vigilante truena en la ronda de la prueba anterior: sus errores salen contados.
    expect(correos[0].text).toContain("cron vigilante");
  });

  it("un descuadre ya avisado que sigue abierto no deja decir «todo cuadra»", async () => {
    const correos = escucharCorreos();
    await E.DB.prepare("INSERT INTO vigilante_estado (clave, valor) VALUES ('dif:usr_abierto', '2000')").run();
    try {
      await resumenSemanal(E, vigila); // el vigilante calla: ya lo había dicho en su ronda
    } finally {
      await E.DB.prepare("DELETE FROM vigilante_estado WHERE clave = 'dif:usr_abierto'").run();
    }
    expect(correos.length).toBe(1);
    expect(correos[0].subject).toContain("hay algo que revisar");
    expect(correos[0].text).not.toContain("Todo cuadra");
    expect(correos[0].text).toContain("usr_abierto ($20.00)");
  });

  it("si el vigilante no pudo correr, el resumen sale igual y lo dice", async () => {
    const correos = escucharCorreos();
    ronda.falla = true;
    await resumenSemanal(E, vigila);
    expect(correos.length).toBe(1);
    expect(correos[0].text).toContain("El vigilante no pudo correr: Stripe no contestó");
    expect(correos[0].subject).not.toContain("todo cuadra");
  });
});
