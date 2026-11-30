import {
  InternalNoteMediaAssetSchema, MAX_INTERNAL_NOTE_UPLOADS,
  type InternalNoteMediaUploadRequest,
} from '@hd/contracts/admin';
import type { PoolClient } from 'pg';
import { activityChanges } from '../activity/changes.js';
import { physicalCleanupAllowed } from '../backup-lease.js';
import type { Database } from '../db/index.js';
import { ApiError, conflict, notFound } from '../errors.js';
import { audit, type Actor } from '../vehicles/service.js';
import type { LocalMediaStore } from './storage.js';

export const internalNoteMediaPath = '/api/v1/admin/internal-note-media';

type NoteMedia = {
  id: string;
  vehicle_id: string;
  version: number;
  state: 'pending'|'uploaded'|'ready'|'deleted';
  content_type: string;
  width: number|null;
  height: number|null;
  expected_size: number;
  position: number|null;
  expires_at: Date;
  created_at: Date;
};
const active = "state<>'deleted' AND (position IS NOT NULL OR expires_at>=statement_timestamp())";
const asset = (row:NoteMedia) => InternalNoteMediaAssetSchema.parse({
  id:row.id,vehicleId:row.vehicle_id,version:row.version,status:row.state,contentType:row.content_type,
  sizeBytes:row.expected_size,width:row.width,height:row.height,
  previewPath:row.state==='ready'? `${internalNoteMediaPath}/${row.id}/preview` : null,
  createdAt:row.created_at.toISOString(),
});

async function lockNoteVehicle(tx:PoolClient,vehicleId:string) {
  const found=await tx.query('SELECT 1 FROM vehicles WHERE id=$1 AND deleted_at IS NULL FOR UPDATE',[vehicleId]);
  if(!found.rowCount)throw notFound();
}

/** The caller already holds the vehicle row lock. Use the same lock order as uploads and cleanup. */
export async function replaceInternalNoteMedia(tx:PoolClient,vehicleId:string,requested:readonly string[]) {
  const ids=requested.map(id=>id.toLowerCase());
  const current=await tx.query<{id:string}>(`SELECT id FROM vehicle_internal_note_media
    WHERE vehicle_id=$1 AND position IS NOT NULL ORDER BY position`,[vehicleId]);
  const before=current.rows.map(row=>row.id);
  if(before.length===ids.length&&before.every((id,i)=>id===ids[i]))return false;
  if(ids.length) {
    const ready=await tx.query(`SELECT id FROM vehicle_internal_note_media
      WHERE vehicle_id=$1 AND id=ANY($2::uuid[]) AND state='ready' AND (${active})`,[vehicleId,ids]);
    if(ready.rowCount!==ids.length) {
      const message='Internal note images must be ready and belong to this vehicle.';
      throw new ApiError(422,'MEDIA_NOT_READY',message,[{path:'noteMediaIds',code:'INVALID_FIELD',message}]);
    }
  }
  // Free the old positions before inserting a new order under the vehicle lock.
  // A removed saved attachment is revoked at commit; its bytes are leased to GC.
  await tx.query(`UPDATE vehicle_internal_note_media SET position=NULL,
      state=CASE WHEN id=ANY($2::uuid[]) THEN state ELSE 'deleted' END,
      version=CASE WHEN id=ANY($2::uuid[]) THEN version ELSE version+1 END
    WHERE vehicle_id=$1 AND position IS NOT NULL`,[vehicleId,ids]);
  if(ids.length) await tx.query(`UPDATE vehicle_internal_note_media m SET position=selected.ordinal-1
    FROM unnest($2::uuid[]) WITH ORDINALITY AS selected(id,ordinal)
    WHERE m.vehicle_id=$1 AND m.id=selected.id`,[vehicleId,ids]);
  return true;
}

export class InternalNoteMedia {
  constructor(private db:Database,private store:LocalMediaStore) {}

  private async lock(tx:PoolClient,id:string,version?:number) {
    const {rows:[owner]}=await tx.query<{vehicle_id:string}>(
      'SELECT vehicle_id FROM vehicle_internal_note_media WHERE id=$1',[id]);
    if(!owner)throw notFound();
    await lockNoteVehicle(tx,owner.vehicle_id);
    const {rows:[row]}=await tx.query<NoteMedia&{expired:boolean}>(`SELECT *,
      expires_at<statement_timestamp() AS expired
      FROM vehicle_internal_note_media WHERE id=$1 FOR UPDATE`,[id]);
    if(!row||row.state==='deleted')throw notFound();
    if(version!==undefined&&row.version!==version)throw conflict();
    return row;
  }

  async create(input:InternalNoteMediaUploadRequest,actor:Actor) {
    return this.db.transaction(async tx=>{
      await lockNoteVehicle(tx,input.vehicleId);
      const {rows:[usage]}=await tx.query<{count:number}>(`SELECT count(*)::int AS count
        FROM vehicle_internal_note_media WHERE vehicle_id=$1 AND ${active}`,[input.vehicleId]);
      if(usage!.count>=MAX_INTERNAL_NOTE_UPLOADS)
        throw new ApiError(422,'MEDIA_NOT_READY','Clear unused internal note uploads before adding another image.');
      const {rows:[row]}=await tx.query<NoteMedia>(`INSERT INTO vehicle_internal_note_media(vehicle_id,content_type,expected_size)
        VALUES($1,$2,$3) RETURNING *`,[input.vehicleId,input.contentType,input.sizeBytes]);
      await audit(tx,actor,'noteMedia.create',row!.vehicle_id,null,1,activityChanges(null,'pending','draft.internal.noteMedia'));
      return {media:asset(row!),method:'PUT' as const,uploadUrl:`${internalNoteMediaPath}/${row!.id}/content`,expiresAt:row!.expires_at.toISOString()};
    });
  }

  async upload(id:string,version:number,bytes:Buffer,contentType:string,actor:Actor) {
    return this.db.transaction(async tx=>{
      const row=await this.lock(tx,id,version);
      if(row.state!=='pending'||row.expired)throw new ApiError(409,'MEDIA_NOT_READY','Upload permit has expired or is already used.');
      if(bytes.length!==row.expected_size||contentType!==row.content_type)
        throw new ApiError(400,'INVALID_REQUEST','Upload does not match its declared size and type.');
      const result=await this.store.put(row.id,bytes,contentType);
      const {rows:[updated]}=await tx.query<NoteMedia>(`UPDATE vehicle_internal_note_media
        SET state='uploaded',width=$2,height=$3,version=version+1 WHERE id=$1 RETURNING *`,[row.id,result.width,result.height]);
      await audit(tx,actor,'noteMedia.upload',row.vehicle_id,version,version+1,activityChanges('pending','uploaded','draft.internal.noteMedia'));
      return asset(updated!);
    });
  }

  async complete(id:string,version:number,actor:Actor) {
    return this.db.transaction(async tx=>{
      const row=await this.lock(tx,id,version);
      if(row.state==='ready'&&(row.position!==null||!row.expired))return asset(row);
      if(row.state!=='uploaded'||row.expired)throw new ApiError(422,'MEDIA_NOT_READY','An active and validated upload is required.');
      await this.store.read(row.id);
      const {rows:[updated]}=await tx.query<NoteMedia>(`UPDATE vehicle_internal_note_media
        SET state='ready',expires_at=now()+interval '24 hours',version=version+1 WHERE id=$1 RETURNING *`,[row.id]);
      await audit(tx,actor,'noteMedia.complete',row.vehicle_id,version,version+1,activityChanges('uploaded','ready','draft.internal.noteMedia'));
      return asset(updated!);
    });
  }

  private async getActive(id:string) {
    const {rows:[row]}=await this.db.pool.query<NoteMedia>(`SELECT m.* FROM vehicle_internal_note_media m
      JOIN vehicles v ON v.id=m.vehicle_id AND v.deleted_at IS NULL WHERE m.id=$1 AND ${active}`,[id]);
    if(!row)throw notFound();
    return row;
  }

  async get(id:string) {
    return asset(await this.getActive(id));
  }

  async preview(id:string) {
    const row=await this.getActive(id);
    if(row.state!=='ready')throw notFound();
    return this.store.read(row.id);
  }

  async list(vehicleId:string) {
    return this.db.transaction(async tx=>{
      await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      if(!(await tx.query('SELECT 1 FROM vehicles WHERE id=$1 AND deleted_at IS NULL',[vehicleId])).rowCount)throw notFound();
      const {rows}=await tx.query<NoteMedia>(`SELECT * FROM vehicle_internal_note_media WHERE vehicle_id=$1 AND ${active}
        ORDER BY position NULLS LAST,created_at,id`,[vehicleId]);
      return {
        items:rows.filter(row=>row.position!==null).map(asset),
        uploads:rows.filter(row=>row.position===null).map(asset),
        used:rows.length, limit:MAX_INTERNAL_NOTE_UPLOADS,
      };
    });
  }

  async remove(id:string,version:number,actor:Actor) {
    const vehicleId=await this.db.transaction(async tx=>{
      const row=await this.lock(tx,id,version);
      if(row.position!==null)throw new ApiError(409,'MEDIA_IN_USE','Remove the saved note attachment first.');
      await tx.query("UPDATE vehicle_internal_note_media SET state='deleted',version=version+1 WHERE id=$1",[row.id]);
      await audit(tx,actor,'noteMedia.delete',row.vehicle_id,version,version+1,activityChanges(row.state,'deleted','draft.internal.noteMedia'));
      return row.vehicle_id;
    });
    await this.removeBytes(id.toLowerCase(),vehicleId);
  }

  private async removeBytes(id:string,vehicleId:string) {
    return this.db.transaction(async tx=>{
      if(!await physicalCleanupAllowed(tx))return false;
      // Soft-deleted cars retain their files for restoration, just like gallery uploads.
      const exists=await tx.query('SELECT 1 FROM vehicles WHERE id=$1 AND deleted_at IS NULL FOR UPDATE',[vehicleId]);
      if(!exists.rowCount)return false;
      const result=await tx.query(`UPDATE vehicle_internal_note_media SET state='deleted'
        WHERE id=$1 AND vehicle_id=$2 AND position IS NULL
          AND (state='deleted' OR expires_at<statement_timestamp()) RETURNING id`,[id,vehicleId]);
      if(!result.rowCount)return false;
      await this.store.remove(id);
      await tx.query('DELETE FROM vehicle_internal_note_media WHERE id=$1',[id]);
      return true;
    });
  }

  async cleanupExpired() {
    const {rows}=await this.db.pool.query<Pick<NoteMedia,'id'|'vehicle_id'>>(`SELECT m.id,m.vehicle_id
      FROM vehicle_internal_note_media m JOIN vehicles v ON v.id=m.vehicle_id AND v.deleted_at IS NULL
      WHERE m.position IS NULL AND (m.state='deleted' OR m.expires_at<now()) ORDER BY m.expires_at,m.id LIMIT 100`);
    let removed=0;
    for(const row of rows) if(await this.removeBytes(row.id,row.vehicle_id))removed++;
    return removed;
  }
}
