import { Client } from 'pg';
import { pathToFileURL } from 'node:url';

export async function schemaDiagram(client) {
  const { rows: columns } = await client.query(`
    SELECT c.table_name, c.column_name, c.data_type, c.is_nullable,
      c.is_identity, c.column_default,
      EXISTS (
        SELECT 1 FROM information_schema.key_column_usage k
        JOIN information_schema.table_constraints t USING (constraint_schema, constraint_name, table_schema, table_name)
        WHERE k.table_schema = c.table_schema AND k.table_name = c.table_name
          AND k.column_name = c.column_name AND t.constraint_type = 'PRIMARY KEY'
      ) AS primary_key
    FROM information_schema.columns c
    WHERE c.table_schema = 'public' AND c.table_name <> 'securedesk_migrations'
    ORDER BY c.table_name COLLATE "C", c.ordinal_position
  `);
  const { rows: foreignKeys } = await client.query(`
    SELECT k.table_name AS child, k.column_name, r.table_name AS parent
    FROM information_schema.key_column_usage k
    JOIN information_schema.referential_constraints f USING (constraint_schema, constraint_name)
    JOIN information_schema.key_column_usage r
      ON (r.constraint_schema, r.constraint_name, r.ordinal_position) =
         (f.unique_constraint_schema, f.unique_constraint_name, k.position_in_unique_constraint)
    WHERE k.table_schema = 'public'
    ORDER BY k.table_name COLLATE "C", k.column_name COLLATE "C"
  `);
  const references = new Set(
    foreignKeys.map(({ child, column_name }) => child + '.' + column_name),
  );
  const tables = Map.groupBy(columns, (column) => column.table_name);
  const lines = ['erDiagram'];
  for (const [table, attributes] of tables) {
    lines.push(`  ${table} {`);
    for (const column of attributes) {
      const type =
        column.data_type === 'timestamp with time zone' ? 'timestamptz' : column.data_type;
      const keys = [
        column.primary_key ? 'PK' : '',
        references.has(table + '.' + column.column_name) ? 'FK' : '',
      ]
        .filter(Boolean)
        .join(', ');
      const notes = [
        column.is_nullable === 'YES' ? 'nullable' : '',
        column.is_identity === 'YES' ? 'generated identity' : '',
        column.column_default ? 'default ' + column.column_default.replaceAll('"', "'") : '',
      ]
        .filter(Boolean)
        .join('; ');
      lines.push(
        `    ${type} ${column.column_name}${keys ? ' ' + keys : ''}${notes ? ' "' + notes + '"' : ''}`,
      );
    }
    lines.push('  }');
  }
  for (const { child, parent, column_name } of foreignKeys) {
    const column = tables.get(child).find((candidate) => candidate.column_name === column_name);
    lines.push(
      `  ${parent} ${column.is_nullable === 'YES' ? '|o' : '||'}--o{ ${child} : "${column_name}"`,
    );
  }
  return lines.join('\n') + '\n';
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.env.DATABASE_MIGRATOR_URL) throw new Error('Set DATABASE_MIGRATOR_URL.');
  const client = new Client({ connectionString: process.env.DATABASE_MIGRATOR_URL });
  try {
    await client.connect();
    process.stdout.write(await schemaDiagram(client));
  } finally {
    await client.end();
  }
}
