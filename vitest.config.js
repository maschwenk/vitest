import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: { pool: 'forks', maxWorkers: 4, environment: 'happy-dom', include: ['tests/*.test.js'], reporters: ['dot'] },
})
