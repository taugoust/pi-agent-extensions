/** Live resources stay on their SDK session owner while /reload replaces the module graph. */
const key = (name: string) => Symbol.for(`pi-agent-extensions.reload.${name}`);

export function handoffRuntime<T>(owner: object, name: string, resource: T): () => void {
  const slot = key(name);
  const offer = (accept: (resource: T) => void) => accept(resource);
  Object.defineProperty(owner, slot, { configurable: true, set: offer });
  return () => {
    if (Object.getOwnPropertyDescriptor(owner, slot)?.set === offer)
      Reflect.deleteProperty(owner, slot);
  };
}

export async function receiveRuntime<T>(
  owner: object,
  name: string,
  rebind: (resource: T) => void | Promise<void>,
): Promise<boolean> {
  const slot = key(name);
  const offer = Object.getOwnPropertyDescriptor(owner, slot)?.set;
  if (!offer) return false;
  let work: void | Promise<void> = undefined;
  offer((resource: T) => {
    work = rebind(resource);
  });
  await work;
  if (Object.getOwnPropertyDescriptor(owner, slot)?.set === offer)
    Reflect.deleteProperty(owner, slot);
  return true;
}
