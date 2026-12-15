// Minimal fake of the SDK surface used by setup: tables, fields, records.
export function emptyBase() {
  let n = 0;
  const id = (p) => `${p}${++n}`;
  const tables = [];
  const makeTable = (name, fields) => {
    const t = {
      id: id("tbl"), name, metas: [], records: new Map(),
      async getFieldMetaList() { return structuredClone(t.metas); },
      async addField(cfg) {
        if (t.metas.some((m) => m.name === cfg.name)) throw new Error("FieldNameRepeated");
        const property = cfg.type === 3 ? { options: cfg.property.options.map((o) => ({ id: id("opt"), name: o.name })) } : (cfg.property || {});
        t.metas.push({ id: id("fld"), name: cfg.name, type: cfg.type, property });
        return t.metas.at(-1).id;
      },
      async getRecords({ pageSize = 200 } = {}) { return { total: t.records.size, hasMore: false, records: [...t.records].slice(0, pageSize).map(([recordId, f]) => ({ recordId, fields: structuredClone(f) })) }; },
      async addRecord({ fields }) { const r = id("rec"); t.records.set(r, structuredClone(fields)); return r; },
      async setRecord(r, { fields }) { t.records.set(r, { ...t.records.get(r), ...structuredClone(fields) }); return r; },
    };
    for (const f of fields) t.addField(f);
    tables.push(t);
    return t;
  };
  makeTable("数据表", [{ type: 1, name: "文本" }]);
  return {
    tables,
    base: {
      async getTableMetaList() { return tables.map((t) => ({ id: t.id, name: t.name })); },
      async getTableById(tid) { const t = tables.find((x) => x.id === tid); if (!t) throw new Error(`no table ${tid}`); return t; },
      async addTable({ name, fields }) {
        if (tables.some((t) => t.name === name)) throw new Error("TableNameRepeated");
        const t = makeTable(name, fields);
        return { tableId: t.id, index: tables.length - 1 };
      },
    },
  };
}
