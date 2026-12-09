// AC1: class syntax — modifiers, fields, overloads, abstract members, implements, index signatures.
interface Shape {
  area(): number;
}
export abstract class Base<T extends object = {}> implements Shape, Iterable<T> {
  [key: string]: unknown;
  public readonly id: number = 1;
  protected name?: string;
  private static count: number = 0;
  declare tag: string;
  value!: T;
  abstract kind(): string;
  abstract readonly sides: number;
  override toString(): string {
    return `Base(${this.id})`;
  }
  area(): number;
  area(scale?: number): number {
    return (scale ?? 1) * 0;
  }
  get label(): string {
    return this.name ?? '';
  }
  set label(v: string) {
    this.name = v;
  }
  static create<U extends object>(this: void, v: U): U {
    return v;
  }
  *[Symbol.iterator](): Iterator<T> {}
}
export class Square extends Base<{ s: number }> {
  sides = 4;
  handler = (e: Event): void => {
    void e;
  };
  kind(): string {
    return 'square';
  }
}
