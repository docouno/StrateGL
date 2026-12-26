import { expect } from 'vitest';

export class Element extends EventTarget {
  readonly style = {};
  readonly attributes = new Map<string, string>();
  readonly children: Element[] = [];
  readonly ownerDocument = doc;
  textContent = '';
  id = '';
  getRootNode() {
    return this;
  }
  matches(query: string) {
    return query === ':focus';
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }
  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }
  hasAttribute(name: string) {
    return this.attributes.has(name);
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
  }
  append(child: Element) {
    this.children.push(child);
  }
  appendChild(child: Element) {
    this.append(child);
    return child;
  }
  remove() {
    this.children.length = 0;
  }
  key(key: string) {
    const event = Object.assign(new Event('keydown', { cancelable: true }), {
      key,
      shiftKey: key.startsWith('Arrow'),
      composedPath: () => [this],
    });
    this.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
  }
}

const doc = {
  defaultView: {
    Document: class {},
    DocumentFragment: class {},
    HTMLElement: Element,
    Element,
    HTMLDetailsElement: class {},
    HTMLLabelElement: class {},
    AbortController,
  },
  createElement: () => new Element(),
};
