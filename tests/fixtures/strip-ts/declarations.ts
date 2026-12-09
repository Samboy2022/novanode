// AC1: whole-statement type declarations are blanked.
export interface User<T = string> extends Base, Other<T> {
  id: T;
  tags: string[];
}
type Id = string | number;
export type Handler<E> = (event: E) => void;
declare module 'virtual' {
  export const x: number;
}
declare global {
  interface Window {
    nn: boolean;
  }
}
declare function external(a: string): void;
export declare const version: string;
export const real = 1;
