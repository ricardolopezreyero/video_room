import { describe, it, expect } from "vitest";
import { esCortesia, entradaGratis } from "../src/lib/cortesia";

describe("cortesía", () => {
  it("toda la gente de SuperLeads entra y transmite gratis por su dominio", () => {
    expect(esCortesia("alguien@superleads.mx")).toBe(true);
    expect(esCortesia("  Nueva.Persona@SuperLeads.MX ")).toBe(true);
    expect(esCortesia("contacto@ingenieriadigital.mx")).toBe(true);
    expect(entradaGratis("creador@gmail.com", "equipo@superleads.mx")).toBe(true);
    expect(entradaGratis("equipo@superleads.mx", "publico@gmail.com")).toBe(true);
  });
  it("no se deja engañar por dominios parecidos", () => {
    for (const e of ["x@superleads.mx.com", "x@notsuperleads.mx", "x@sub.superleads.mx", "superleads.mx@gmail.com", "x@superleads.com"]) expect(esCortesia(e)).toBe(false);
    expect(esCortesia(null)).toBe(false);
    expect(entradaGratis("a@gmail.com", "b@hotmail.com")).toBe(false);
  });
  it("las cuentas sueltas de la lista siguen igual", () => {
    expect(esCortesia("reyero.ricardo@gmail.com")).toBe(true);
  });
});
