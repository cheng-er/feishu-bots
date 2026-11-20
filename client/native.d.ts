declare module "react-native" {
  import type { ComponentType, PropsWithChildren } from "react";
  export const View: ComponentType<PropsWithChildren>;
  export const Text: ComponentType<PropsWithChildren>;
}
