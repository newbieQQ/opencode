import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261229040732_worktree_relations",
  statements: [
    `
        CREATE TABLE \`worktree_relation\` (
          \`project_id\` text NOT NULL,
          \`source\` text NOT NULL,
          \`target\` text NOT NULL,
          \`kind\` text NOT NULL,
          \`time_created\` integer NOT NULL,
          CONSTRAINT \`worktree_relation_pk\` PRIMARY KEY(\`project_id\`, \`source\`, \`target\`, \`kind\`),
          CONSTRAINT \`fk_worktree_relation_project_id_source_worktree_project_id_directory_fk\` FOREIGN KEY (\`project_id\`,\`source\`) REFERENCES \`worktree\`(\`project_id\`,\`directory\`) ON DELETE CASCADE,
          CONSTRAINT \`fk_worktree_relation_project_id_target_worktree_project_id_directory_fk\` FOREIGN KEY (\`project_id\`,\`target\`) REFERENCES \`worktree\`(\`project_id\`,\`directory\`) ON DELETE CASCADE
        );
      `,
  ],
}

export default migration
