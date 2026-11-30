import { readConfig } from './config.js';
import { createDatabase } from './db/index.js';
import { InternalNoteMedia } from './media/internal-notes.js';
import { MediaService } from './media/service.js';
import { LocalMediaStore } from './media/storage.js';

const config=readConfig();const db=createDatabase(config.databaseUrl,2);
const mediaRoot=new LocalMediaStore(config.mediaRoot);
try {
  const gallery=await new MediaService(db,mediaRoot).cleanupExpired();
  const internalNotesRemoved=await new InternalNoteMedia(db,mediaRoot).cleanupExpired();
  console.log({...gallery,internalNotesRemoved});
}
finally {await db.close();}
