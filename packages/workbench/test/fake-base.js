// Minimal fake of the SDK surface used by setup: tables, fields, records.
export function emptyBase({ failAt, failAfter = false, pageLimit = Infinity } = {}) {
  let n = 0;
  const id = (p) => `${p}${++n}`;
  const tables = [];
  let writes = 0;
  // A failure can mean the call didn't land, or just its response was lost.
  function write(fn) {
    const fail = ++writes === failAt;
    if (fail && !failAfter) throw new Error("interrupted before write");
    const result = fn();
    if (fail) throw new Error("interrupted after write");
    return result;
  }
  const makeTable = (name, fields) => {
    function addField(cfg) {
      if (t.metas.some((m) => m.name === cfg.name)) throw new Error("FieldNameRepeated");
      const property = cfg.type === 3 ? { options: cfg.property.options.map((o) => ({ id: id("opt"), name: o.name })) } : (cfg.property || {});
      t.metas.push({ id: id("fld"), name: cfg.name, type: cfg.type, property });
      return t.metas.at(-1).id;
    }
    const t = {
      id: id("tbl"), name, metas: [], records: new Map(),
      async getFieldMetaList() { return structuredClone(t.metas); },
      async addField(cfg) { return write(() => addField(cfg)); },
      async getRecords({ pageSize = 200, pageToken } = {}) {
        const start = Number(pageToken || 0);
        const end = start + Math.min(pageSize, pageLimit);
        const records = [...t.records].slice(start, end).map(([recordId, f]) => ({ recordId, fields: structuredClone(f) }));
        const hasMore = end < t.records.size;
        return { total: t.records.size, hasMore, pageToken: hasMore ? String(end) : undefined, records };
      },
      async addRecord({ fields }) {
        return write(() => {
          const r = id("rec");
          t.records.set(r, structuredClone(fields));
          return r;
        });
      },
      async setRecord(r, { fields }) {
        return write(() => {
          if (!t.records.has(r)) throw new Error("RecordNotFound");
          t.records.set(r, { ...t.records.get(r), ...structuredClone(fields) });
          return r;
        });
      },
    };
    for (const f of fields) addField(f); // Part of addTable, not a second SDK call.
    tables.push(t);
    return t;
  };
  makeTable("数据表", [{ type: 1, name: "文本" }]);
  return {
    tables,
    get writes() { return writes; },
    base: {
      async getTableMetaList() { return tables.map((t) => ({ id: t.id, name: t.name })); },
      async getTableById(tid) { const t = tables.find((x) => x.id === tid); if (!t) throw new Error(`no table ${tid}`); return t; },
      async addTable({ name, fields }) {
        if (tables.some((t) => t.name === name)) throw new Error("TableNameRepeated");
        const t = write(() => makeTable(name, fields));
        return { tableId: t.id, index: tables.length - 1 };
      },
    },
  };
}
