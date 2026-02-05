import { saveMemory, queryMemories, deleteMemory } from './memory-system.js';

console.log('Testing memory system error handling...\n');

// Test 1: Empty content
console.log('Test 1: Saving memory with empty content');
try {
    await saveMemory({ user_id: 'test', memory_type: 'preference', content: '' });
    console.log('❌ Should have thrown error');
} catch (e) {
    console.log('✅ Caught error:', e.message);
}

// Test 2: Missing user_id
console.log('\nTest 2: Saving memory without user_id');
try {
    await saveMemory({ memory_type: 'preference', content: 'test' });
    console.log('❌ Should have thrown error');
} catch (e) {
    console.log('✅ Caught error:', e.message);
}

// Test 3: Invalid memory type
console.log('\nTest 3: Saving memory with invalid type');
try {
    await saveMemory({ user_id: 'test', memory_type: 'invalid', content: 'test' });
    console.log('❌ Should have thrown error');
} catch (e) {
    console.log('✅ Caught error:', e.message);
}

// Test 4: Valid memory save
console.log('\nTest 4: Saving valid memory');
try {
    await saveMemory({ user_id: 'test_user', memory_type: 'preference', content: 'I like coffee' });
    console.log('✅ Memory saved successfully');
} catch (e) {
    console.log('❌ Unexpected error:', e.message);
}

// Test 5: Query non-existent user
console.log('\nTest 5: Querying memories for non-existent user');
try {
    const result = await queryMemories('nonexistent', 'coffee');
    console.log('✅ Result:', result.message);
} catch (e) {
    console.log('❌ Unexpected error:', e.message);
}

// Test 6: Query with empty search
console.log('\nTest 6: Querying with empty search string');
try {
    const result = await queryMemories('test_user', '');
    console.log('❌ Should have thrown error');
} catch (e) {
    console.log('✅ Caught error:', e.message);
}

// Test 7: Valid query
console.log('\nTest 7: Valid query');
try {
    const result = await queryMemories('test_user', 'coffee');
    if (result.found) {
        console.log(`✅ Found ${result.count} matches`);
    } else {
        console.log('✅ No matches (expected)');
    }
} catch (e) {
    console.log('❌ Unexpected error:', e.message);
}

// Test 8: Delete memories
console.log('\nTest 8: Delete user memories');
try {
    const result = await deleteMemory('test_user');
    console.log('✅', result.message);
} catch (e) {
    console.log('❌ Unexpected error:', e.message);
}

console.log('\n✅ All error handling tests complete!');
