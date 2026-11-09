from __future__ import annotations


class Animal:
    """A base animal."""

    def __init__(self, name: str) -> None:
        self.name = name

    def speak(self) -> str:
        raise NotImplementedError


class Dog(Animal):
    def speak(self) -> str:
        return f"{self.name} says woof"


class Cat(Animal):
    def speak(self) -> str:
        return f"{self.name} says meow"


def make_sound(animal: Animal) -> str:
    return animal.speak()
