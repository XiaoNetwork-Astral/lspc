from pkg.animals import Animal, Dog, make_sound


def feed(animal: Animal) -> str:
    return make_sound(animal)


def show() -> str:
    return feed(Dog("Rex"))
