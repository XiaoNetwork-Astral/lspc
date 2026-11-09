import { Circle, describeShape, type Shape } from './geometry.js';

const circle = new Circle(2);

export function main(): string {
  return describeShape(circle);
}

export function shapeOf(): Shape {
  return circle;
}
