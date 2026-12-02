export const mergeAdminManagementRecords = (preferredRecords, additionalRecords) => {
  const merged = new Map();
  for (const record of preferredRecords) {
    const id = String(record.id || record._id || '');
    if (id) merged.set(id, record);
  }
  for (const record of additionalRecords) {
    const id = String(record.id || record._id || '');
    if (id && !merged.has(id)) merged.set(id, record);
  }
  return [...merged.values()];
};
