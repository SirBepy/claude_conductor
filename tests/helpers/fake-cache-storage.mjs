/** The slice of the Cache API the phone's stores use, over a Map that outlives a
 *  module reload, which is what "Android closed the app" looks like to the code.
 *  `files` is the whole store, keyed by pathname. */
export function fakeCacheStorage() {
  const files = new Map();
  const pathOf = (key) => new URL(typeof key === "string" ? key : key.url, "http://phone.test").pathname;
  const cache = {
    put: async (key, res) => { files.set(pathOf(key), await res.text()); },
    match: async (key) => (files.has(pathOf(key)) ? new Response(files.get(pathOf(key))) : undefined),
    keys: async () => [...files.keys()].map((path) => ({ url: `http://phone.test${path}` })),
    delete: async (key) => files.delete(pathOf(key)),
  };
  return { files, open: async () => cache };
}
