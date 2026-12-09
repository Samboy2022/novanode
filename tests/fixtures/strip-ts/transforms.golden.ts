// AC2: enum, namespace, parameter properties and import = require are transformed on the same lines.
const  path = require('node:path');
var Color;(function (Color) {var Red, Green, Blue;Color[Color["Red"] = Red = 0] = "Red";Color[Color["Green"] = Green = 5] = "Green";Color[Color["Blue"] = Blue = 6] = "Blue";})(Color || (Color = {}));




var Dir;(function (Dir) {var Up, Down;Dir["Up"] = Up = 'UP';Dir["Down"] = Down = 'DOWN';})(Dir || (Dir = {}));
var Flags;(function (Flags) {var None, A, B, AB;Flags[Flags["None"] = None = 0] = "None";Flags[Flags["A"] = A = 1 << 0] = "A";Flags[Flags["B"] = B = 1 << 1] = "B";Flags[Flags["AB"] = AB = A | B] = "AB";})(Flags || (Flags = {}));
var Geometry;(function (Geometry) {
         const unit = Geometry.unit = 1;
         function double(n        )         {
    return n * 2 * unit;
  }Geometry.double = double;
  var Inner;(function (Inner) {
           const deep = Inner.deep = 'deep';
  })(Inner || (Inner = {}));Geometry.Inner = Inner;
})(Geometry || (Geometry = {}));
                     
                                  
 
class Point {
  constructor(       x        ,                  y         = 0) {this.x = x;this.y = y;}
  sum()         {
    return this.x + this.y;
  }
}
class Point3 extends Point {
  constructor(x        ,        z        ) {
    super(x, 0);this.z = z;
  }
}
const result = [
  Color.Green, Color[6], Dir.Down, Flags.AB, Geometry.double(21), Geometry.Inner.deep,
  new Point(1, 2).sum(), new Point3(1, 5).z, path.basename('/a/b.txt'),
];
module.exports = { result };
