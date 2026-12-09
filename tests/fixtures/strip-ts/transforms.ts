// AC2: enum, namespace, parameter properties and import = require are transformed on the same lines.
import path = require('node:path');
enum Color {
  Red,
  Green = 5,
  Blue,
}
const enum Dir { Up = 'UP', Down = 'DOWN' }
enum Flags { None = 0, A = 1 << 0, B = 1 << 1, AB = A | B }
namespace Geometry {
  export const unit = 1;
  export function double(n: number): number {
    return n * 2 * unit;
  }
  export namespace Inner {
    export const deep = 'deep';
  }
}
namespace OnlyTypes {
  export interface P { x: number }
}
class Point {
  constructor(public x: number, private readonly y: number = 0) {}
  sum(): number {
    return this.x + this.y;
  }
}
class Point3 extends Point {
  constructor(x: number, public z: number) {
    super(x, 0);
  }
}
const result = [
  Color.Green, Color[6], Dir.Down, Flags.AB, Geometry.double(21), Geometry.Inner.deep,
  new Point(1, 2).sum(), new Point3(1, 5).z, path.basename('/a/b.txt'),
];
module.exports = { result };
