import json

with open("package.json") as source:
    package = json.load(source)

package.pop("devDependencies", None)

with open("package.json", "w") as target:
    json.dump(package, target)

with open("package-lock.json") as source:
    lock = json.load(source)

lock["packages"] = {
    key: value for key, value in lock["packages"].items() if not value.get("dev", False)
}
lock["packages"][""].pop("devDependencies", None)

with open("package-lock.json", "w") as target:
    json.dump(lock, target)
