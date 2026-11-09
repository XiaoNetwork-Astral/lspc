export interface Shape {
  area(): number;
  name(): string;
}

export type ShapeName = string;

export class Circle implements Shape {
  constructor(private readonly radius: number) {}

  area(): number {
    return Math.PI * this.radius ** 2;
  }

  name(): string {
    return 'circle';
  }
}

export class Square implements Shape {
  constructor(private readonly side: number) {}

  area(): number {
    return this.side ** 2;
  }

  name(): string {
    return 'square';
  }
}

export function describeShape(shape: Shape): string {
  return `${shape.name()}: ${shape.area()}`;
}
