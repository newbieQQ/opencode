import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261229095934_worktree_identity_and_file_boundaries",
  statements: [
    `
        CREATE TABLE \`session_file_boundary\` (
          \`session_id\` text NOT NULL,
          \`seq\` integer NOT NULL,
          \`previous\` text,
          CONSTRAINT \`session_file_boundary_pk\` PRIMARY KEY(\`session_id\`, \`seq\`),
          CONSTRAINT \`fk_session_file_boundary_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
        );
      `,
    `ALTER TABLE \`worktree\` ADD \`identity\` text;`,
  ],
}

export default migration
