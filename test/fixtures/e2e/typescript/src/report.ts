import { type ShapeName, describeShape, type Shape } from './geometry.js';

export function report(shape: Shape): string {
  const name: ShapeName = shape.name();
  return `${name}: ${describeShape(shape)}`;
}
