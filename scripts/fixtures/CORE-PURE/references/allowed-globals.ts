import { offset } from "./offset.ts";

type Shape = { readonly navigator: typeof performance };
export function convert(process: string, millis: number) {
  const { floor } = Math;
  const obj = { process, navigator: Number(process), offset };
  return JSON.stringify(Object.entries(obj).concat([
    [String(floor(millis)), new Date(millis).toISOString()],
    ["utc", Date.UTC(2000, 0, 1)],
    ["parse", Date.parse(process)],
  ]));
}
export function shadow() {
  const process = { env: "local" };
  return process.env;
}

export function injected(Math: { random(): number }, Date: () => number) {
  const { random } = Math;
  return random() + Date();
}
