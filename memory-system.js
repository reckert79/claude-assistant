import fs from 'fs';
import path from 'path';
import sqlite3 from 'sqlite3';

const MEMORY_DIR = path.join(process.env.HOME, 'claude-assistant');
const DB_PATH = path.join(MEMORY_DIR, 'memories.db');

// Initialize memory system
export function initMemoryDB() {
    if (!fs.existsSync(MEMORY_DIR)) {
        fs.mkdirSync(MEMORY_DIR, { recursive: true });
    }

    const db = new (sqlite3.verbose().Database)(DB_PATH);
    db.serialize(() => {
        db.run(`CREATE TABLE IF NOT EXISTS memories (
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
        )`);

        db.run('CREATE INDEX IF NOT EXISTS idx_user ON memories(user_id)');
        db.run('CREATE INDEX IF NOT EXISTS idx_type ON memories(memory_type)');
        db.run('CREATE INDEX IF NOT EXISTS idx_importance ON memories(importance)');
        db.run('CREATE INDEX IF NOT EXISTS idx_accessed ON memories(last_accessed)');
    });
    db.close();

    console.log('Memory system initialized:', DB_PATH);
}

// Load all memories for a user from DB
function loadMemoriesFromDB(userId) {
    return new Promise((resolve, reject) => {
        const db = new (sqlite3.verbose().Database)(DB_PATH);
        db.all(
            `SELECT * FROM memories WHERE user_id = ? ORDER BY importance DESC, last_accessed DESC LIMIT 50`,
            [userId],
            (err, rows) => {
                db.close();
                if (err) reject(err);
                else resolve(rows || []);
            }
        );
    });
}

// Add a memory entry to DB
export function saveMemory(memory) {
    return new Promise((resolve, reject) => {
        try {
            if (!memory || !memory.user_id) {
                reject(new Error('Memory must have a user_id'));
                return;
            }

            if (!memory.content || memory.content.trim() === '') {
                reject(new Error('Memory content cannot be empty'));
                return;
            }

            const validTypes = ['preference', 'instruction', 'fact', 'note'];
            if (!memory.memory_type || !validTypes.includes(memory.memory_type)) {
                reject(new Error(`Memory type must be one of: ${validTypes.join(', ')}`));
                return;
            }

            const db = new (sqlite3.verbose().Database)(DB_PATH);
            db.run(
                `INSERT INTO memories (user_id, memory_type, content, context, importance, tags)
                 VALUES (?, ?, ?, ?, ?, ?)`,
                [
                    memory.user_id,
                    memory.memory_type,
                    memory.content.trim(),
                    memory.context || null,
                    memory.importance || 5,
                    memory.tags || null
                ],
                function(err) {
                    db.close();
                    if (err) {
                        reject(new Error(`Failed to save memory: ${err.message}`));
                    } else {
                        resolve({ success: true, id: this.lastID });
                    }
                }
            );
        } catch (error) {
            reject(new Error(`Failed to save memory: ${error.message}`));
        }
    });
}

// Get memory summary for system prompt
export async function getMemorySummary(userId) {
    try {
        if (!userId || typeof userId !== 'string') {
            console.warn('Invalid userId provided to getMemorySummary');
            return '';
        }

        const memories = await loadMemoriesFromDB(userId);
        if (!memories || memories.length === 0) {
            return '';
        }

        // Update access timestamps
        const db = new (sqlite3.verbose().Database)(DB_PATH);
        const ids = memories.map(m => m.id).join(',');
        db.run(
            `UPDATE memories SET last_accessed = CURRENT_TIMESTAMP, access_count = access_count + 1 WHERE id IN (${ids})`
        );
        db.close();

        // Format memories by type
        let summary = '\n\nREMEMBERED CONTEXT:';

        const prefs = memories.filter(m => m.memory_type === 'preference');
        if (prefs.length > 0) {
            summary += '\n\nPreferences:';
            prefs.forEach(m => summary += `\n- ${m.content}`);
        }

        const instructions = memories.filter(m => m.memory_type === 'instruction');
        if (instructions.length > 0) {
            summary += '\n\nInstructions:';
            instructions.forEach(m => summary += `\n- ${m.content}`);
        }

        const facts = memories.filter(m => m.memory_type === 'fact');
        if (facts.length > 0) {
            summary += '\n\nFacts:';
            facts.forEach(m => summary += `\n- ${m.content}`);
        }

        const notes = memories.filter(m => m.memory_type === 'note');
        if (notes.length > 0) {
            summary += '\n\nNotes:';
            notes.forEach(m => summary += `\n- ${m.content}`);
        }

        return summary;
    } catch (e) {
        console.error('Error loading memory summary:', e.message);
        return '';
    }
}

// Auto-extract memories from conversation
export function extractMemoriesFromText(text, userId) {
    try {
        // Validate inputs
        if (!text || typeof text !== 'string' || text.trim() === '') {
            return [];
        }

        if (!userId || typeof userId !== 'string') {
            console.warn('Invalid userId provided to extractMemoriesFromText');
            return [];
        }

        const extracted = [];
        const lower = text.toLowerCase();

        // Detect preferences
        if (lower.includes('i like') || lower.includes('i love') || lower.includes('i prefer')) {
            const match = text.match(/(i (?:like|love|prefer) [^.!?]+)/i);
            if (match && match[1].trim().length > 0) {
                extracted.push({
                    user_id: userId,
                    memory_type: 'preference',
                    content: match[1].trim()
                });
            }
        }

        // Detect dislikes
        if (lower.includes('i hate') || lower.includes('i dont like') || lower.includes('i dislike')) {
            const match = text.match(/(i (?:hate|don't like|dislike) [^.!?]+)/i);
            if (match && match[1].trim().length > 0) {
                extracted.push({
                    user_id: userId,
                    memory_type: 'preference',
                    content: match[1].trim()
                });
            }
        }

        // Detect standing instructions
        if (lower.includes('always do') || lower.includes('never do') || lower.includes('remember to')) {
            const match = text.match(/((?:always|never) [^.!?]+|remember to [^.!?]+)/i);
            if (match && match[1].trim().length > 0) {
                extracted.push({
                    user_id: userId,
                    memory_type: 'instruction',
                    content: match[1].trim()
                });
            }
        }

        return extracted;
    } catch (error) {
        console.error('Error extracting memories:', error.message);
        return [];
    }
}

// Query memories for a user (search through DB)
export function queryMemories(userId, searchQuery) {
    return new Promise((resolve, reject) => {
        try {
            if (!userId || typeof userId !== 'string') {
                reject(new Error('Valid userId required to query memories'));
                return;
            }

            if (!searchQuery || typeof searchQuery !== 'string' || searchQuery.trim() === '') {
                reject(new Error('Search query cannot be empty'));
                return;
            }

            const db = new (sqlite3.verbose().Database)(DB_PATH);
            db.all(
                `SELECT * FROM memories
                 WHERE user_id = ? AND (content LIKE ? OR context LIKE ? OR tags LIKE ?)
                 ORDER BY importance DESC, last_accessed DESC`,
                [userId, `%${searchQuery}%`, `%${searchQuery}%`, `%${searchQuery}%`],
                (err, rows) => {
                    db.close();
                    if (err) {
                        reject(new Error(`Failed to query memories: ${err.message}`));
                    } else if (!rows || rows.length === 0) {
                        resolve({ found: false, message: `No memories found matching "${searchQuery}"` });
                    } else {
                        resolve({ found: true, matches: rows, count: rows.length });
                    }
                }
            );
        } catch (error) {
            reject(new Error(`Failed to query memories: ${error.message}`));
        }
    });
}

// Delete all memories for a user
export function deleteMemory(userId, memoryId = null) {
    return new Promise((resolve, reject) => {
        try {
            if (!userId || typeof userId !== 'string') {
                reject(new Error('Valid userId required to delete memories'));
                return;
            }

            const db = new (sqlite3.verbose().Database)(DB_PATH);

            if (memoryId) {
                // Delete specific memory
                db.run('DELETE FROM memories WHERE id = ? AND user_id = ?', [memoryId, userId], function(err) {
                    db.close();
                    if (err) {
                        reject(new Error(`Failed to delete memory: ${err.message}`));
                    } else if (this.changes === 0) {
                        resolve({ deleted: false, message: 'Memory not found' });
                    } else {
                        resolve({ deleted: true, message: 'Memory deleted successfully' });
                    }
                });
            } else {
                // Delete all memories for user
                db.run('DELETE FROM memories WHERE user_id = ?', [userId], function(err) {
                    db.close();
                    if (err) {
                        reject(new Error(`Failed to delete memories: ${err.message}`));
                    } else if (this.changes === 0) {
                        resolve({ deleted: false, message: 'No memories exist for this user' });
                    } else {
                        resolve({ deleted: true, message: `${this.changes} memories deleted successfully` });
                    }
                });
            }
        } catch (error) {
            reject(new Error(`Failed to delete memories: ${error.message}`));
        }
    });
}

// Get all memories for a user
export function getMemories(userId) {
    return loadMemoriesFromDB(userId);
}

// Search memories (alias for queryMemories)
export function searchMemories(userId, query) {
    return queryMemories(userId, query);
}

// Update memory importance
export function updateMemoryImportance(memoryId, importance) {
    return new Promise((resolve, reject) => {
        const db = new (sqlite3.verbose().Database)(DB_PATH);
        db.run(
            'UPDATE memories SET importance = ? WHERE id = ?',
            [importance, memoryId],
            function(err) {
                db.close();
                if (err) reject(err);
                else resolve({ success: true, changes: this.changes });
            }
        );
    });
}
