import sqlite3 from 'sqlite3';
import path from 'path';
import fs from 'fs';

const DB_PATH = path.join(process.env.HOME!, 'claude-assistant/memories.db');

// Initialize memory database
export function initMemoryDB(): void {
  const db = new (sqlite3.verbose().Database)(DB_PATH);

  db.serialize(() => {
    // Core memory table
    db.run(`
      CREATE TABLE IF NOT EXISTS memories (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL,
        memory_type TEXT NOT NULL,
        content TEXT NOT NULL,
        context TEXT,
        importance INTEGER DEFAULT 5,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        last_accessed TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        access_count INTEGER DEFAULT 0,
        tags TEXT
      )
    `);

    // Indexes for fast retrieval
    db.run('CREATE INDEX IF NOT EXISTS idx_user ON memories(user_id)');
    db.run('CREATE INDEX IF NOT EXISTS idx_type ON memories(memory_type)');
    db.run('CREATE INDEX IF NOT EXISTS idx_importance ON memories(importance)');
    db.run('CREATE INDEX IF NOT EXISTS idx_accessed ON memories(last_accessed)');
  });

  db.close();
  console.log('Memory DB initialized:', DB_PATH);
}

// Memory types
export enum MemoryType {
  PREFERENCE = 'preference',     // User likes/dislikes
  FACT = 'fact',                // Factual info about user
  HABIT = 'habit',              // Recurring patterns
  INSTRUCTION = 'instruction',   // Standing instructions
  CONTEXT = 'context',          // Conversational context
  GOAL = 'goal'                 // User goals/objectives
}

export interface Memory {
  id?: number;
  user_id: string;
  memory_type: MemoryType;
  content: string;
  context?: string;
  importance?: number;  // 1-10 scale
  tags?: string[];
}

// Save a new memory
export function saveMemory(memory: Memory): Promise<number> {
  return new Promise((resolve, reject) => {
    const db = new (sqlite3.verbose().Database)(DB_PATH);
    const tags = memory.tags ? memory.tags.join(',') : '';

    db.run(
      `INSERT INTO memories (user_id, memory_type, content, context, importance, tags)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        memory.user_id,
        memory.memory_type,
        memory.content,
        memory.context || '',
        memory.importance || 5,
        tags
      ],
      function(err) {
        db.close();
        if (err) reject(err);
        else resolve(this.lastID);
      }
    );
  });
}

// Retrieve memories for a user
export function getMemories(userId: string, type?: MemoryType, limit: number = 50): Promise<Memory[]> {
  return new Promise((resolve, reject) => {
    const db = new (sqlite3.verbose().Database)(DB_PATH);

    let sql = `
      SELECT id, user_id, memory_type, content, context, importance, tags,
             access_count, created_at, last_accessed
      FROM memories
      WHERE user_id = ?
    `;

    const params: any[] = [userId];

    if (type) {
      sql += ' AND memory_type = ?';
      params.push(type);
    }

    sql += ' ORDER BY importance DESC, last_accessed DESC LIMIT ?';
    params.push(limit);

    db.all(sql, params, (err, rows: any[]) => {
      if (err) {
        db.close();
        reject(err);
        return;
      }

      // Update access count for retrieved memories
      if (rows.length > 0) {
        const ids = rows.map(r => r.id).join(',');
        db.run(`
          UPDATE memories
          SET access_count = access_count + 1,
              last_accessed = CURRENT_TIMESTAMP
          WHERE id IN (${ids})
        `);
      }

      db.close();

      const memories = rows.map(row => ({
        id: row.id,
        user_id: row.user_id,
        memory_type: row.memory_type,
        content: row.content,
        context: row.context,
        importance: row.importance,
        tags: row.tags ? row.tags.split(',') : []
      }));

      resolve(memories);
    });
  });
}

// Search memories by keyword
export function searchMemories(userId: string, keyword: string): Promise<Memory[]> {
  return new Promise((resolve, reject) => {
    const db = new (sqlite3.verbose().Database)(DB_PATH);

    const sql = `
      SELECT id, user_id, memory_type, content, context, importance, tags
      FROM memories
      WHERE user_id = ? AND (
        content LIKE ? OR
        context LIKE ? OR
        tags LIKE ?
      )
      ORDER BY importance DESC, last_accessed DESC
      LIMIT 20
    `;

    const searchTerm = `%${keyword}%`;

    db.all(sql, [userId, searchTerm, searchTerm, searchTerm], (err, rows: any[]) => {
      db.close();
      if (err) reject(err);
      else {
        const memories = rows.map(row => ({
          id: row.id,
          user_id: row.user_id,
          memory_type: row.memory_type,
          content: row.content,
          context: row.context,
          importance: row.importance,
          tags: row.tags ? row.tags.split(',') : []
        }));
        resolve(memories);
      }
    });
  });
}

// Update memory importance
export function updateMemoryImportance(memoryId: number, importance: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const db = new (sqlite3.verbose().Database)(DB_PATH);

    db.run(
      'UPDATE memories SET importance = ? WHERE id = ?',
      [importance, memoryId],
      (err) => {
        db.close();
        if (err) reject(err);
        else resolve();
      }
    );
  });
}

// Delete a memory
export function deleteMemory(memoryId: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const db = new (sqlite3.verbose().Database)(DB_PATH);

    db.run('DELETE FROM memories WHERE id = ?', [memoryId], (err) => {
      db.close();
      if (err) reject(err);
      else resolve();
    });
  });
}

// Get memory summary for system prompt
export function getMemorySummary(userId: string): Promise<string> {
  return new Promise(async (resolve) => {
    try {
      const memories = await getMemories(userId, undefined, 20);

      if (memories.length === 0) {
        resolve('');
        return;
      }

      const grouped: Record<string, string[]> = {};

      memories.forEach(m => {
        if (!grouped[m.memory_type]) {
          grouped[m.memory_type] = [];
        }
        grouped[m.memory_type].push(m.content);
      });

      let summary = '\nREMEMBERED CONTEXT:\n';

      Object.entries(grouped).forEach(([type, items]) => {
        summary += `${type.toUpperCase()}:\n`;
        items.forEach(item => summary += `- ${item}\n`);
      });

      resolve(summary);
    } catch (e) {
      resolve('');
    }
  });
}

// Auto-extract memories from conversation
export function extractMemoriesFromText(text: string, userId: string): Memory[] {
  const extracted: Memory[] = [];
  const lower = text.toLowerCase();

  // Detect preferences
  if (lower.includes('i like') || lower.includes('i love') || lower.includes('i prefer')) {
    const match = text.match(/(i (?:like|love|prefer) [^.!?]+)/i);
    if (match) {
      extracted.push({
        user_id: userId,
        memory_type: MemoryType.PREFERENCE,
        content: match[1],
        importance: 7
      });
    }
  }

  // Detect dislikes
  if (lower.includes('i hate') || lower.includes('i dont like') || lower.includes('i dislike')) {
    const match = text.match(/(i (?:hate|don't like|dislike) [^.!?]+)/i);
    if (match) {
      extracted.push({
        user_id: userId,
        memory_type: MemoryType.PREFERENCE,
        content: match[1],
        importance: 7
      });
    }
  }

  // Detect habits
  if (lower.includes('i usually') || lower.includes('i always') || lower.includes('every day')) {
    const match = text.match(/(i (?:usually|always) [^.!?]+|every day [^.!?]+)/i);
    if (match) {
      extracted.push({
        user_id: userId,
        memory_type: MemoryType.HABIT,
        content: match[1],
        importance: 6
      });
    }
  }

  // Detect standing instructions
  if (lower.includes('always do') || lower.includes('never do') || lower.includes('remember to')) {
    const match = text.match(/((?:always|never) [^.!?]+|remember to [^.!?]+)/i);
    if (match) {
      extracted.push({
        user_id: userId,
        memory_type: MemoryType.INSTRUCTION,
        content: match[1],
        importance: 8
      });
    }
  }

  return extracted;
}
