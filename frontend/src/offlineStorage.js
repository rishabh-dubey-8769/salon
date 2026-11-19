const DATABASE_NAME = 'salonflow-offline';
const DATABASE_VERSION = 1;
const RECORD_STORE = 'records';
const OUTBOX_STORE = 'messageOutbox';

let databasePromise;

const requestResult = (request) => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error || new Error('Offline storage request failed.'));
});

const transactionComplete = (transaction) => new Promise((resolve, reject) => {
  transaction.oncomplete = () => resolve();
  transaction.onerror = () => reject(transaction.error || new Error('Offline storage transaction failed.'));
  transaction.onabort = () => reject(transaction.error || new Error('Offline storage transaction was aborted.'));
});

const openDatabase = () => {
  if (!databasePromise) {
    databasePromise = new Promise((resolve, reject) => {
      if (!window.indexedDB) {
        reject(new Error('This browser does not support offline storage.'));
        return;
      }

      const request = window.indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
      request.onupgradeneeded = () => {
        const database = request.result;
        if (!database.objectStoreNames.contains(RECORD_STORE)) {
          const records = database.createObjectStore(RECORD_STORE, { keyPath: 'key' });
          records.createIndex('userId', 'userId', { unique: false });
        }
        if (!database.objectStoreNames.contains(OUTBOX_STORE)) {
          const outbox = database.createObjectStore(OUTBOX_STORE, { keyPath: 'clientMessageId' });
          outbox.createIndex('userId', 'userId', { unique: false });
        }
      };
      request.onsuccess = () => {
        request.result.onversionchange = () => request.result.close();
        resolve(request.result);
      };
      request.onerror = () => reject(request.error || new Error('Could not open offline storage.'));
      request.onblocked = () => reject(new Error('Offline storage is busy in another tab. Close other SalonFlow tabs and try again.'));
    }).catch((error) => {
      databasePromise = null;
      throw error;
    });
  }
  return databasePromise;
};

export async function getOfflineRecord(key) {
  const database = await openDatabase();
  const transaction = database.transaction(RECORD_STORE, 'readonly');
  const complete = transactionComplete(transaction);
  const [record] = await Promise.all([
    requestResult(transaction.objectStore(RECORD_STORE).get(key)),
    complete,
  ]);
  return record?.value ?? null;
}

export async function putOfflineRecord(key, userId, value) {
  const database = await openDatabase();
  const transaction = database.transaction(RECORD_STORE, 'readwrite');
  const complete = transactionComplete(transaction);
  await Promise.all([
    requestResult(transaction.objectStore(RECORD_STORE).put({
      key,
      userId: userId || 'public',
      value,
      updatedAt: Date.now(),
    })),
    complete,
  ]);
}

export async function clearOfflineUserData(userId) {
  if (!userId) return;
  const database = await openDatabase();
  const transaction = database.transaction([RECORD_STORE, OUTBOX_STORE], 'readwrite');
  const complete = transactionComplete(transaction);

  const deleteMatchingRecords = (index) => new Promise((resolve, reject) => {
    const request = index.openCursor(window.IDBKeyRange.only(userId));
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) {
        resolve();
        return;
      }
      cursor.delete();
      cursor.continue();
    };
    request.onerror = () => reject(request.error || new Error('Could not clear offline account data.'));
  });

  const records = transaction.objectStore(RECORD_STORE);
  const outbox = transaction.objectStore(OUTBOX_STORE);
  await Promise.all([
    deleteMatchingRecords(records.index('userId')),
    deleteMatchingRecords(outbox.index('userId')),
    complete,
  ]);
}

export async function getQueuedMessages(userId) {
  const database = await openDatabase();
  const transaction = database.transaction(OUTBOX_STORE, 'readonly');
  const complete = transactionComplete(transaction);
  const [messages] = await Promise.all([
    requestResult(transaction.objectStore(OUTBOX_STORE).index('userId').getAll(userId)),
    complete,
  ]);
  return messages.sort((first, second) => first.createdAt - second.createdAt);
}

export async function queueMessage(message) {
  const database = await openDatabase();
  const transaction = database.transaction(OUTBOX_STORE, 'readwrite');
  const complete = transactionComplete(transaction);
  await Promise.all([
    requestResult(transaction.objectStore(OUTBOX_STORE).put(message)),
    complete,
  ]);
}

export async function removeQueuedMessage(clientMessageId) {
  const database = await openDatabase();
  const transaction = database.transaction(OUTBOX_STORE, 'readwrite');
  const complete = transactionComplete(transaction);
  await Promise.all([
    requestResult(transaction.objectStore(OUTBOX_STORE).delete(clientMessageId)),
    complete,
  ]);
}
