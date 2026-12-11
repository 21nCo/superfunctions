export const table = 'stored_entries';
export const model = 'entry';
export const fieldColumns = {
  id: 'entry_id',
  restrictParent: 'restrict_parent',
  passiveParent: 'passive_parent',
  left: 'left_ref',
  right: 'right_ref',
  implicitParent: 'implicit_parent',
};

export const seedStatements = [
  `CREATE TABLE ${table} (
    entry_id INTEGER PRIMARY KEY,
    restrict_parent INTEGER REFERENCES ${table}(entry_id) ON DELETE RESTRICT,
    passive_parent INTEGER REFERENCES ${table}(entry_id),
    left_ref INTEGER,
    right_ref INTEGER,
    target_a INTEGER,
    target_b INTEGER,
    "[]" INTEGER,
    implicit_parent INTEGER REFERENCES ${table},
    UNIQUE (target_b, target_a),
    FOREIGN KEY (right_ref, left_ref) REFERENCES ${table}(target_b, target_a)
      ON DELETE SET NULL ON UPDATE CASCADE
  )`,
  `CREATE TABLE ${model} (
    entry_id INTEGER PRIMARY KEY,
    restrict_parent INTEGER REFERENCES ${model}(entry_id) ON DELETE CASCADE
  )`,
  `CREATE TABLE no_references (
    entry_id INTEGER PRIMARY KEY, "references" TEXT DEFAULT 'REFERENCES', 例references TEXT, suffix\uFEFFreferences TEXT
  )`,
  `INSERT INTO ${table}(entry_id, target_a, target_b) VALUES (1, 20, 10)`,
  `INSERT INTO ${model}(entry_id) VALUES (50)`,
  'INSERT INTO no_references(entry_id) VALUES (100)',
];

export const virtualTableStatement = 'CREATE VIRTUAL TABLE entry_search USING fts5(references, body)';

export const expectedKeys = [
  { sourceColumns: ['restrict_parent'], targetColumns: ['entry_id'], onDelete: 'RESTRICT', onUpdate: 'NO ACTION' },
  { sourceColumns: ['passive_parent'], targetColumns: ['entry_id'], onDelete: 'NO ACTION', onUpdate: 'NO ACTION' },
  { sourceColumns: ['right_ref', 'left_ref'], targetColumns: ['target_b', 'target_a'], onDelete: 'SET NULL', onUpdate: 'CASCADE' },
  { sourceColumns: ['implicit_parent'], targetColumns: [null], onDelete: 'NO ACTION', onUpdate: 'NO ACTION' },
].map((key) => ({ sourceTable: table, targetTable: table, ...key }));

export function readStoredRows(query) {
  return Promise.all([table, model, 'no_references'].map((name) =>
    query(`SELECT * FROM ${name} ORDER BY entry_id`),
  ));
}
