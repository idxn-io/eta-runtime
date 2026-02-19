#!/usr/bin/env node

/**
 * Manual test for browser channel chat history persistence.
 * 
 * This script:
 * 1. Starts a browser plugin with a test token
 * 2. Simulates an authenticated connection
 * 3. Sends some messages to build history
 * 4. Disconnects and reconnects
 * 5. Verifies that history is sent on the new connection
 */

import { EventBus } from './dist/core/event-bus.js';
import { MessageReceivedEvent, MessageSendEvent } from './dist/core/event-types.js';
import { BrowserChannelPlugin } from './dist/channels/browser/plugin.js';
import { WebSocket } from 'ws';

const TEST_TOKEN = 'test-history-token-123';
const TEST_PORT = 3738;

async function runTest() {
  console.log('🧪 Starting browser history persistence test...');
  
  // Step 1: Start the browser plugin
  const bus = new EventBus();
  const plugin = new BrowserChannelPlugin(
    { token: TEST_TOKEN, port: TEST_PORT },
    { staticDir: './dist/channels/browser/static' }
  );
  
  await plugin.start(bus);
  console.log('✅ Browser plugin started');
  
  try {
    // Step 2: First connection - authenticate and send some messages
    console.log('📱 First connection: sending messages to build history...');
    const ws1 = new WebSocket(`ws://localhost:${TEST_PORT}/ws`);
    
    await new Promise((resolve, reject) => {
      ws1.on('open', () => {
        // Auth message
        ws1.send(JSON.stringify({ type: 'message', content: 'Hello for the first time!', token: TEST_TOKEN }));
      });
      
      let messageCount = 0;
      const expectedMessages = ['Hello for the first time!', 'This is my second message', 'And a third one for good measure'];
      
      ws1.on('message', (data) => {
        const msg = JSON.parse(data.toString());
        
        if (msg.type === 'auth' && msg.status === 'ok') {
          console.log('  ✅ First connection authenticated');
          
          // Send a few messages to build history
          setTimeout(() => {
            ws1.send(JSON.stringify({ type: 'message', content: 'This is my second message' }));
          }, 50);
          
          setTimeout(() => {
            ws1.send(JSON.stringify({ type: 'message', content: 'And a third one for good measure' }));
          }, 100);
        }
        
        if (msg.type === 'message' && msg.final) {
          messageCount++;
          console.log(`  📨 Got response ${messageCount}/3`);
          
          if (messageCount >= 3) {
            ws1.close();
            setTimeout(resolve, 100); // Give it time to close
          }
        }
      });
      
      ws1.on('error', reject);
    });
    
    // Step 3: Second connection - should receive history
    console.log('🔄 Second connection: checking for history...');
    const ws2 = new WebSocket(`ws://localhost:${TEST_PORT}/ws`);
    
    const historyMessages = [];
    
    await new Promise((resolve, reject) => {
      ws2.on('open', () => {
        // Auth message (no content, just auth)
        ws2.send(JSON.stringify({ type: 'message', content: '', token: TEST_TOKEN }));
      });
      
      ws2.on('message', (data) => {
        const msg = JSON.parse(data.toString());
        
        if (msg.type === 'auth' && msg.status === 'ok') {
          console.log('  ✅ Second connection authenticated');
        }
        
        if (msg.type === 'history') {
          historyMessages.push({ role: msg.role, content: msg.content, timestamp: msg.timestamp });
          console.log(`  📜 History message: [${msg.role}] ${msg.content.substring(0, 50)}...`);
        }
        
        // Wait a bit after auth for all history to arrive
        if (msg.type === 'auth' && msg.status === 'ok') {
          setTimeout(() => {
            ws2.close();
            resolve();
          }, 200);
        }
      });
      
      ws2.on('error', reject);
    });
    
    // Step 4: Verify results
    console.log('🔍 Verifying results...');
    
    if (historyMessages.length === 0) {
      throw new Error('No history messages received!');
    }
    
    // Should have user + assistant messages
    const userMessages = historyMessages.filter(m => m.role === 'user');
    const assistantMessages = historyMessages.filter(m => m.role === 'assistant');
    
    console.log(`  📊 Received ${userMessages.length} user messages, ${assistantMessages.length} assistant messages`);
    
    // Check that we got the expected user messages
    const expectedUserMessages = ['Hello for the first time!', 'This is my second message', 'And a third one for good measure'];
    
    for (const expected of expectedUserMessages) {
      const found = userMessages.find(m => m.content === expected);
      if (!found) {
        throw new Error(`Missing expected user message: "${expected}"`);
      }
      console.log(`  ✅ Found expected message: "${expected}"`);
    }
    
    // Verify chronological order
    for (let i = 1; i < historyMessages.length; i++) {
      if (historyMessages[i].timestamp < historyMessages[i-1].timestamp) {
        throw new Error('History messages not in chronological order!');
      }
    }
    console.log('  ✅ Messages are in chronological order');
    
    console.log('🎉 All tests passed! Browser history persistence is working correctly.');
    
  } finally {
    await plugin.stop();
    console.log('🛑 Browser plugin stopped');
  }
}

// Add a simple echo response handler to the bus for testing
function setupEchoResponder(bus) {
  bus.subscribe(MessageReceivedEvent, async (event) => {
    if (event.channel === 'browser') {
      // Echo back with a simple response
      const response = new MessageSendEvent(
        'browser',
        `Echo: ${typeof event.content === 'string' ? event.content : '[complex content]'}`,
        event.sessionKey
      );
      
      setTimeout(() => {
        bus.emit(response);
      }, 10);
    }
  });
}

// Run the test
(async () => {
  try {
    await runTest();
    process.exit(0);
  } catch (error) {
    console.error('❌ Test failed:', error.message);
    console.error(error.stack);
    process.exit(1);
  }
})();