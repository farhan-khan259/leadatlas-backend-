import { createCipheriv, createDecipheriv, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { sha } from './data.js';
const derive = promisify(scrypt);
export const cookieName = 'la_pro_session';
export class HttpError extends Error {
  constructor(status,message) { super(message); this.status=status; }
}
export async function passwordHash(password) {
  const salt = randomBytes(24).toString('hex');
  return salt + ':' + (await derive(password,salt,64,{N:32768,maxmem:64*1024*1024})).toString('hex');
}
export async function matchesPassword(password,saved) {
  const [salt, hash] = saved.split(':');
  return timingSafeEqual(await derive(password,salt,64,{N:32768,maxmem:64*1024*1024}),Buffer.from(hash,'hex'));
}
export function tokenFrom(req) {
  return (req.headers.cookie || '').match(/(?:^|;\s*)la_pro_session=([0-9a-f]{64})(?:;|$)/)?.[1] || '';
}
export function setSessionCookie(res, token, config) {
  res.cookie(cookieName,token,{httpOnly:true,secure:config.secure,sameSite:'strict',path:'/',maxAge:token?12*3600_000:0});
}
export async function newSession(db,user,res,config) {
  const token=randomBytes(32).toString('hex');
  await db.sessions.insertOne({_id:sha(token),owner:user._id,createdAt:new Date(),expiresAt:new Date(Date.now()+12*3600_000),revision:user.revision});
  setSessionCookie(res,token,config);
}
export function userStatus(user) {
  if (user.disabled) return 'Disabled';
  if (user.validUntil && +user.validUntil<=Date.now()) return 'Expired';
  return user.mustChange ? 'Pending setup' : 'Active';
}
export async function activeUser(db,req) {
  const token=tokenFrom(req);
  const session=token && await db.sessions.findOne({_id:sha(token),expiresAt:{$gt:new Date()}});
  if (!session) throw new HttpError(401,'Sign in to continue.');
  const user=await db.users.findOne({_id:session.owner,revision:session.revision});
  if (!user) throw new HttpError(401,'Sign in again to continue.');
  const status=userStatus(user);
  if (['Expired','Disabled'].includes(status)) throw new HttpError(403,`Your access is ${status.toLowerCase()}. Contact your administrator.`);
  return user;
}
export function seal(text,key) {
  const iv=randomBytes(12);
  const cipher=createCipheriv('aes-256-gcm',key,iv);
  return Buffer.concat([iv,cipher.update(text,'utf8'),cipher.final(),cipher.getAuthTag()]).toString('base64');
}
export function openSecret(value,key) {
  const data=Buffer.from(value,'base64');
  const decipher=createDecipheriv('aes-256-gcm',key,data.subarray(0,12));
  decipher.setAuthTag(data.subarray(-16));
  return Buffer.concat([decipher.update(data.subarray(12,-16)),decipher.final()]).toString('utf8');
}
