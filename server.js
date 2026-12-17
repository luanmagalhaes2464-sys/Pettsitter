import 'dotenv/config';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import session from 'express-session';
import connectPgSimple from 'connect-pg-simple';
import bcrypt from 'bcryptjs';
import pg from 'pg';
import { z } from 'zod';
import { google } from 'googleapis';
import nodemailer from 'nodemailer';

const { Pool } = pg;
pg.types.setTypeParser(1082, value => value);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = Number(process.env.PORT || 3000);
const PROD = process.env.NODE_ENV === 'production';
const DB = process.env.DATABASE_URL || '';
const pool = new Pool({ connectionString: DB || undefined, ssl: DB && !DB.includes('localhost') ? { rejectUnauthorized: false } : undefined, max: 10 });

app.set('trust proxy', 1);
app.use(helmet({ contentSecurityPolicy: { directives: { defaultSrc:["'self'"], scriptSrc:["'self'"], styleSrc:["'self'","'unsafe-inline'"], imgSrc:["'self'",'data:'], connectSrc:["'self'"], objectSrc:["'none'"], frameAncestors:["'none'"] } } }));
app.use(express.json({ limit: '80kb' }));
app.use(express.urlencoded({ extended: false, limit: '80kb' }));
// Permite apenas ao site público estático enviar pré-solicitações ao backend.
// Não habilitar CORS global: login, sessões e área administrativa ficam na origem do servidor.
const publicSiteOrigins = new Set((process.env.PUBLIC_SITE_ORIGINS || 'https://casal-pet-sitter-site.onrender.com')
  .split(',').map(origin => origin.trim().replace(/\/+$/, '')).filter(Boolean));
app.use('/api/bookings', (req, res, next) => {
  const origin = req.get('origin');
  res.vary('Origin');
  const allowed = Boolean(origin && publicSiteOrigins.has(origin));
  if (allowed) {
    res.set('Access-Control-Allow-Origin', origin);
    res.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.set('Access-Control-Allow-Headers', 'Content-Type, Accept');
    res.set('Access-Control-Max-Age', '600');
  }
  if (req.method === 'OPTIONS') return res.sendStatus(allowed ? 204 : 403);
  next();
});
const PgStore = connectPgSimple(session);
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.createHash('sha256').update('casal-pet-sitter-session:'+DB).digest('hex');
app.use(session({ store: DB ? new PgStore({ pool, tableName:'cps_session', createTableIfMissing:true }) : undefined, secret:SESSION_SECRET, resave:false, saveUninitialized:false, name:'cps.sid', cookie:{ httpOnly:true, secure:PROD, sameSite:'lax', maxAge:12*60*60*1000 } }));
app.use('/vendor/fullcalendar',express.static(path.join(__dirname,'node_modules/fullcalendar'),{maxAge:PROD?'7d':0}));
app.use('/vendor/fullcalendar-core',express.static(path.join(__dirname,'node_modules/@fullcalendar/core'),{maxAge:PROD?'7d':0}));
app.use(express.static(path.join(__dirname,'public'), { maxAge: 0, etag: true }));
app.get('/favicon.ico',(_req,res)=>res.redirect(301,'/favicon.svg'));

const OWNER_WHATSAPP = process.env.OWNER_WHATSAPP || '5532999108979';
const WIFE_WHATSAPP = process.env.WIFE_WHATSAPP || '5531996377552';
const OWNER_EMAIL = process.env.OWNER_EMAIL || 'luanmagalhaes2464@gmail.com';
const WIFE_EMAIL = process.env.WIFE_EMAIL || 'belaisapr@gmail.com';
const SERVICE = { pet_sitter:'Pet sitter', pet_sitter_passeio:'Pet sitter + passeio', passeio:'Passeio', hospedagem:'Hospedagem', vacinacao:'Vacinação' };
const STATUS = { new:'Nova', analyzing:'Em análise', confirmed:'Confirmada', completed:'Concluída', cancelled:'Cancelada' };
const STATUS_KEYS = Object.keys(STATUS);
const money = n => new Intl.NumberFormat('pt-BR',{style:'currency',currency:'BRL'}).format(Number(n||0));
const phone = v => String(v||'').replace(/\D/g,'');
const waPhone = v => { const p=phone(v); return p.startsWith('55')?p:(p.length===10||p.length===11?'55'+p:p); };
const dateBr = v => { const s=String(v||'').slice(0,10).split('-'); return s.length===3?s.reverse().join('/'):String(v||''); };
const text = (v,n=500) => String(v||'').trim().slice(0,n);
const d = v => new Date(String(v)+'T12:00:00-03:00');
const daysInclusive = (a,b) => Math.max(0,Math.floor((d(b)-d(a))/86400000)+1);
const stayDays = (a,b) => Math.max(1,Math.ceil((d(b)-d(a))/86400000));
function addIsoDays(value,n=1){const x=new Date(String(value).slice(0,10)+'T12:00:00Z');x.setUTCDate(x.getUTCDate()+n);return x.toISOString().slice(0,10)}
function normalizeSpecificDates(values=[]){return [...new Set((Array.isArray(values)?values:[]).map(v=>String(v).slice(0,10)).filter(v=>/^\d{4}-\d{2}-\d{2}$/.test(v)))].sort()}
function normalizeSpecificSchedule(values=[],fallbackDates=[],defaultVisits=1){
  const map=new Map();
  for(const item of Array.isArray(values)?values:[]){const date=String(item?.date||'').slice(0,10);if(!/^\d{4}-\d{2}-\d{2}$/.test(date))continue;map.set(date,{date,visits:Math.max(1,Math.min(10,Number(item?.visits||defaultVisits||1)))})}
  for(const date of normalizeSpecificDates(fallbackDates)){if(!map.has(date))map.set(date,{date,visits:Math.max(1,Math.min(10,Number(defaultVisits||1)))})}
  return [...map.values()].sort((a,b)=>a.date.localeCompare(b.date));
}
function bookingDateLabel(b){const dates=normalizeSpecificDates(b.specificDates||b.specific_dates||[]);return (b.dateMode||b.date_mode)==='specific'&&dates.length?'Dias: '+dates.map(dateBr).join(', '):'Período: '+dateBr(b.startDate||b.start_date)+' a '+dateBr(b.endDate||b.end_date)}
function bookingVisitLabel(b){if(!['pet_sitter','pet_sitter_passeio'].includes(b.service))return null;const schedule=normalizeSpecificSchedule(b.specificSchedule||b.specific_schedule||[],b.specificDates||b.specific_dates||[],b.visits);return (b.dateMode||b.date_mode)==='specific'&&schedule.length?'Visitas: '+schedule.map(x=>dateBr(x.date)+': '+x.visits).join(' • '):'Visitas por dia: '+b.visits}
function resolveBookingDates(p){const schedule=normalizeSpecificSchedule(p.specificSchedule,p.specificDates,p.visits),specific=normalizeSpecificDates(schedule.map(x=>x.date));if(p.dateMode==='specific'&&specific.length){return{dateMode:'specific',specificDates:specific,specificSchedule:schedule,startDate:specific[0],endDate:specific[specific.length-1]}}return{dateMode:'range',specificDates:[],specificSchedule:[],startDate:p.startDate,endDate:p.endDate}}

function calc(service,start,end,visits,counts={}){
  const n = Math.max(1,Math.min(10,Number(visits||1)));
  const dogs=Math.max(0,Number(counts.dogCount||0)),cats=Math.max(0,Number(counts.catCount||0));
  const smallPets=['birdCount','hamsterCount','guineaPigCount','fishCount','otherCount'].reduce((sum,key)=>sum+Math.max(0,Number(counts[key]||0)),0);
  const specific=normalizeSpecificDates(counts.specificDates||[]),schedule=normalizeSpecificSchedule(counts.specificSchedule||[],specific,n);
  const isSpecific=counts.dateMode==='specific'&&specific.length,days=isSpecific?specific.length:daysInclusive(start,end);
  const totalVisits=isSpecific&&schedule.length?schedule.reduce((sum,x)=>sum+x.visits,0):days*n;
  if (!days) throw new Error('Período inválido.');
  if (service==='pet_sitter') return { total:totalVisits*35, detail:isSpecific?totalVisits+' visita(s) distribuída(s) em '+days+' dia(s) × R$ 35':days+' dia(s) × '+n+' visita(s)/dia × R$ 35 (sem acréscimo por quantidade de animais)' };
  if (service==='pet_sitter_passeio') { const rate=50;return { total:totalVisits*rate, detail:isSpecific?totalVisits+' visita(s) em '+days+' dia(s) × R$ 50 (R$ 35 pet sitter + R$ 15 passeio de 15 min)':days+' dia(s) × '+n+' visita(s)/dia × R$ 50 (R$ 35 pet sitter + R$ 15 passeio de 15 min)' }; }
  if (service==='passeio') return { total:days*dogs*50, detail:days+' passeio(s) × '+dogs+' cão(ães) × R$ 50' };
  if (service==='hospedagem') {
    const q=stayDays(start,end),billable=dogs+cats,rate=q>5?65:70,known=q*billable*rate;
    if(smallPets>0||billable===0)return {total:null,detail:(billable?q+' diária(s) × '+billable+' cão/gato × R$ '+rate+' = '+money(known)+'; ':'')+'demais animais: valor a validar'};
    return { total:known, detail:q+' diária(s) × '+billable+' cão/gato × R$ '+rate+(q>5?' (desconto para mais de 5 diárias)':'') };
  }
  if (service==='vacinacao') return { total:null, detail:'Valor definido após avaliação do protocolo e da vacina indicada.' };
  throw new Error('Serviço inválido.');
}

async function initDb(){
  if(!DB) return;
  await pool.query('CREATE TABLE IF NOT EXISTS cps_users(id BIGSERIAL PRIMARY KEY,name VARCHAR(120) NOT NULL,email VARCHAR(200) UNIQUE NOT NULL,password_hash TEXT NOT NULL,role VARCHAR(30) NOT NULL DEFAULT \'admin\',active BOOLEAN NOT NULL DEFAULT TRUE,created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())');
  await pool.query('CREATE TABLE IF NOT EXISTS cps_bookings(id UUID PRIMARY KEY,service VARCHAR(60) NOT NULL,start_date DATE NOT NULL,end_date DATE NOT NULL,visits INTEGER NOT NULL DEFAULT 1,tutor_name VARCHAR(140) NOT NULL,phone VARCHAR(40) NOT NULL,street VARCHAR(220) NOT NULL,neighborhood VARCHAR(140) NOT NULL,animal_count INTEGER NOT NULL DEFAULT 1,animals VARCHAR(300) NOT NULL,notes TEXT,estimated_total NUMERIC(12,2),price_detail VARCHAR(300),status VARCHAR(30) NOT NULL DEFAULT \'new\',calendar_event_id VARCHAR(255),whatsapp_sent BOOLEAN NOT NULL DEFAULT FALSE,source VARCHAR(40) NOT NULL DEFAULT \'site\',created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())');
  await pool.query('CREATE TABLE IF NOT EXISTS cps_client_profiles(id UUID PRIMARY KEY,name VARCHAR(140) NOT NULL,phone VARCHAR(40) NOT NULL UNIQUE,street VARCHAR(220) NOT NULL,neighborhood VARCHAR(140) NOT NULL,updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())');
  await pool.query('ALTER TABLE cps_bookings ADD COLUMN IF NOT EXISTS client_profile_id UUID REFERENCES cps_client_profiles(id)');
  await pool.query('CREATE INDEX IF NOT EXISTS cps_bookings_client_profile_idx ON cps_bookings(client_profile_id)');
  await pool.query('ALTER TABLE cps_bookings ADD COLUMN IF NOT EXISTS email_sent BOOLEAN NOT NULL DEFAULT FALSE');
  await pool.query("ALTER TABLE cps_bookings ADD COLUMN IF NOT EXISTS date_mode VARCHAR(20) NOT NULL DEFAULT 'range'");
  await pool.query("ALTER TABLE cps_bookings ADD COLUMN IF NOT EXISTS specific_dates JSONB NOT NULL DEFAULT '[]'::jsonb");
  await pool.query("ALTER TABLE cps_bookings ADD COLUMN IF NOT EXISTS specific_schedule JSONB NOT NULL DEFAULT '[]'::jsonb");
  await pool.query("ALTER TABLE cps_bookings ALTER COLUMN calendar_event_id TYPE TEXT");
  await pool.query('CREATE INDEX IF NOT EXISTS cps_bookings_dates_idx ON cps_bookings(start_date,end_date); CREATE INDEX IF NOT EXISTS cps_bookings_status_idx ON cps_bookings(status); CREATE INDEX IF NOT EXISTS cps_bookings_phone_idx ON cps_bookings(phone)');
  await pool.query('CREATE TABLE IF NOT EXISTS cps_payments(id UUID PRIMARY KEY,booking_id UUID REFERENCES cps_bookings(id) ON DELETE SET NULL,amount NUMERIC(12,2) NOT NULL CHECK(amount>=0),method VARCHAR(40) NOT NULL DEFAULT \'pix\',paid_at DATE NOT NULL DEFAULT CURRENT_DATE,note VARCHAR(300),created_by BIGINT REFERENCES cps_users(id) ON DELETE SET NULL,created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())');
  await pool.query('CREATE TABLE IF NOT EXISTS cps_expenses(id UUID PRIMARY KEY,amount NUMERIC(12,2) NOT NULL CHECK(amount>=0),category VARCHAR(100) NOT NULL,occurred_at DATE NOT NULL DEFAULT CURRENT_DATE,note VARCHAR(300),created_by BIGINT REFERENCES cps_users(id) ON DELETE SET NULL,created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())');
  await pool.query('CREATE TABLE IF NOT EXISTS cps_audit_log(id BIGSERIAL PRIMARY KEY,user_id BIGINT REFERENCES cps_users(id) ON DELETE SET NULL,action VARCHAR(100) NOT NULL,entity_type VARCHAR(60),entity_id VARCHAR(100),metadata JSONB,created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())');
  await seed(process.env.ADMIN_EMAIL,process.env.ADMIN_PASSWORD,process.env.ADMIN_NAME||'Luan');
  await seed(process.env.SECOND_ADMIN_EMAIL,process.env.SECOND_ADMIN_PASSWORD,process.env.SECOND_ADMIN_NAME||'Isabela');
}
async function seed(email,password,name){ if(!email||!password)return; const e=email.trim().toLowerCase(); const found=await pool.query('SELECT id FROM cps_users WHERE email=$1',[e]); if(found.rowCount)return; const hash=await bcrypt.hash(password,12); await pool.query('INSERT INTO cps_users(name,email,password_hash,role) VALUES($1,$2,$3,\'admin\')',[name,e,hash]); }

function bookingMsg(b){
  const tutorChat='https://wa.me/'+waPhone(b.phone);
  return ['🐾 Nova pré-solicitação — Casal Pet Sitter','Código: '+b.id,'Serviço: '+SERVICE[b.service],bookingDateLabel(b),bookingVisitLabel(b),'Tutor: '+b.tutorName,'Telefone: '+b.phone,'Falar com o tutor: '+tutorChat,'Endereço: '+b.street+' — '+b.neighborhood+', Viçosa/MG','Animais: '+b.animalCount+' ('+b.animals+')','Observações: '+(b.notes||'Não informado'),'Estimativa: '+(b.estimatedTotal==null?'A confirmar':money(b.estimatedTotal)),'Cálculo: '+b.priceDetail,'Status: aguardando confirmação de disponibilidade.'].filter(Boolean).join('\n');
}
function customerBookingMsg(b){
  return ['Olá! 🐾 Fiz uma pré-reserva pelo site do Casal Pet Sitter.','Código: '+b.id.slice(0,8),'Nome: '+b.tutorName,'Serviço: '+SERVICE[b.service],'Período: '+dateBr(b.startDate)+' a '+dateBr(b.endDate),bookingVisitLabel(b),'Telefone informado: '+b.phone,'Endereço: '+b.street+' — '+b.neighborhood+', Viçosa/MG','Animais: '+b.animalCount+' ('+b.animals+')','Observações: '+(b.notes||'Não informado'),'Estimativa: '+(b.estimatedTotal==null?'A confirmar':money(b.estimatedTotal)),'Gostaria de confirmar a disponibilidade.'].filter(Boolean).join('\n');
}

async function deliverEmail({subject,text:plainText,html}){
  const recipients=[OWNER_EMAIL,WIFE_EMAIL];
  if(process.env.GOOGLE_EMAIL_WEBHOOK_URL&&process.env.GOOGLE_EMAIL_WEBHOOK_SECRET){
    const response=await fetch(process.env.GOOGLE_EMAIL_WEBHOOK_URL,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({secret:process.env.GOOGLE_EMAIL_WEBHOOK_SECRET,to:recipients,subject,text:plainText,html})});
    const result=await response.json().catch(()=>({}));
    if(!response.ok||!result.ok)throw new Error('Google Mail webhook '+response.status+': '+(result.error||'falha no envio'));
    return true;
  }
  const host=process.env.SMTP_HOST,user=process.env.SMTP_USER,pass=process.env.SMTP_PASS;
  if(!host||!user||!pass)return false;
  const port=Number(process.env.SMTP_PORT||587),secure=String(process.env.SMTP_SECURE??'false').toLowerCase()==='true';
  const transporter=nodemailer.createTransport({host,port,secure,connectionTimeout:10000,greetingTimeout:10000,socketTimeout:15000,auth:{user,pass}});
  await transporter.sendMail({from:process.env.EMAIL_FROM||('Casal Pet Sitter <'+user+'>'),to:recipients.join(','),subject,text:plainText,html});
  return true;
}

async function sendBookingEmail(b){
  const subject='🐾 Nova pré-reserva • '+SERVICE[b.service]+' • '+b.tutorName+' • '+dateBr(b.startDate);
  const tutorUrl='https://wa.me/'+waPhone(b.phone);
  const panelUrl=process.env.APP_BASE_URL||'https://casal-pet-sitter.onrender.com';
  const html=`<div style="font-family:Arial,sans-serif;color:#3c3026;line-height:1.55">
    <h2>🐾 Nova pré-reserva — Casal Pet Sitter</h2>
    <p><strong>Serviço:</strong> ${SERVICE[b.service]}</p>
    <p><strong>Datas:</strong> ${bookingDateLabel(b).replace(/^Período: |^Dias: /,'')}</p>
    <p><strong>Tutor:</strong> ${b.tutorName}<br><strong>Telefone:</strong> ${b.phone}</p>
    <p><a href="${tutorUrl}">Conversar com o tutor pelo WhatsApp</a></p>
    <p><strong>Endereço:</strong> ${b.street} — ${b.neighborhood}, Viçosa/MG</p>
    <p><strong>Animais:</strong> ${b.animalCount} (${b.animals})</p>
    <p><strong>Observações:</strong> ${b.notes||'Não informado'}</p>
    <p><strong>Estimativa:</strong> ${b.estimatedTotal==null?'A confirmar':money(b.estimatedTotal)}</p>
    <p><strong>Status:</strong> aguardando confirmação.</p>
    <p><a href="${panelUrl}/login">Abrir painel administrativo para confirmar ou recusar</a></p>
    <hr><p style="color:#74685c;font-size:13px">A pré-reserva só entra na agenda depois que vocês alterarem o status para Confirmada.</p>
  </div>`;
  return deliverEmail({subject,text:bookingMsg(b)+'\n\nAbra o painel para confirmar: '+panelUrl+'/login',html});
}
async function createSingleCalendar(b){
  if(process.env.GOOGLE_EMAIL_WEBHOOK_URL&&process.env.GOOGLE_EMAIL_WEBHOOK_SECRET){
    const response=await fetch(process.env.GOOGLE_EMAIL_WEBHOOK_URL,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({
      action:'calendar_create',secret:process.env.GOOGLE_EMAIL_WEBHOOK_SECRET,
      title:'Casal Pet Sitter • '+SERVICE[b.service]+' • '+b.tutorName,
      startDate:b.startDate,endDate:b.endDate,
      location:b.street+', '+b.neighborhood+', Viçosa - MG',description:bookingMsg(b)
    })});
    const result=await response.json().catch(()=>({}));
    if(!response.ok||!result.ok)throw new Error('Google Calendar webhook '+response.status+': '+(result.error||'falha ao criar evento'));
    return result.eventId||('google-'+b.id);
  }
  const client=process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL, key=(process.env.GOOGLE_PRIVATE_KEY||'').replace(/\\n/g,'\n'), calendarId=process.env.GOOGLE_CALENDAR_ID;
  if(!client||!key||!calendarId) return null;
  const auth=new google.auth.JWT({email:client,key,scopes:['https://www.googleapis.com/auth/calendar']});
  const api=google.calendar({version:'v3',auth});
  const start=new Date(b.startDate+'T09:00:00-03:00'), end=new Date(b.endDate+'T18:00:00-03:00'); if(end<=start)end.setHours(start.getHours()+1);
  const r=await api.events.insert({calendarId,sendUpdates:'all',requestBody:{summary:'Pré-solicitação • '+SERVICE[b.service]+' • '+b.tutorName,location:b.street+', '+b.neighborhood+', Viçosa - MG',description:bookingMsg(b),start:{dateTime:start.toISOString(),timeZone:'America/Sao_Paulo'},end:{dateTime:end.toISOString(),timeZone:'America/Sao_Paulo'},attendees:[{email:OWNER_EMAIL},{email:WIFE_EMAIL}]}});
  return r.data.id||null;
}

async function createCalendar(b){
  const dates=normalizeSpecificDates(b.specificDates||[]),schedule=normalizeSpecificSchedule(b.specificSchedule||[],dates,b.visits);
  if((b.dateMode||'range')!=='specific'||!dates.length)return createSingleCalendar(b);
  const ids=[];
  for(const day of dates){const item=schedule.find(x=>x.date===day);const id=await createSingleCalendar({...b,startDate:day,endDate:day,visits:item?.visits||b.visits,dateMode:'range',specificDates:[],specificSchedule:[]});if(id)ids.push(id)}
  return ids.length?JSON.stringify(ids):null;
}

async function calendarWebhook(action,payload={}){
  if(!process.env.GOOGLE_EMAIL_WEBHOOK_URL||!process.env.GOOGLE_EMAIL_WEBHOOK_SECRET)return null;
  const response=await fetch(process.env.GOOGLE_EMAIL_WEBHOOK_URL,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action,secret:process.env.GOOGLE_EMAIL_WEBHOOK_SECRET,...payload})});
  const result=await response.json().catch(()=>({}));
  if(!response.ok||!result.ok)throw new Error('Google Calendar webhook '+response.status+': '+(result.error||'falha na agenda'));
  return result;
}

async function deleteSingleCalendarEvent(eventId){
  if(!eventId)return true;
  if(process.env.GOOGLE_EMAIL_WEBHOOK_URL&&process.env.GOOGLE_EMAIL_WEBHOOK_SECRET){await calendarWebhook('calendar_delete',{eventId});return true;}
  const client=process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL,key=(process.env.GOOGLE_PRIVATE_KEY||'').replace(/\\n/g,'\n'),calendarId=process.env.GOOGLE_CALENDAR_ID;
  if(!client||!key||!calendarId)return false;
  const auth=new google.auth.JWT({email:client,key,scopes:['https://www.googleapis.com/auth/calendar']});
  await google.calendar({version:'v3',auth}).events.delete({calendarId,eventId,sendUpdates:'all'});
  return true;
}
async function deleteCalendarEvent(stored){
  if(!stored)return true;let ids=[stored];try{const parsed=JSON.parse(stored);if(Array.isArray(parsed))ids=parsed}catch{}
  for(const id of ids){const ok=await deleteSingleCalendarEvent(id);if(!ok)return false}return true;
}

const bookingSchema=z.object({service:z.enum(['pet_sitter','pet_sitter_passeio','passeio','hospedagem','vacinacao']),dateMode:z.enum(['range','specific']).optional().default('range'),specificDates:z.array(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)).max(60).optional().default([]),specificSchedule:z.array(z.object({date:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),visits:z.coerce.number().int().min(1).max(10)})).max(60).optional().default([]),startDate:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),endDate:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),visits:z.coerce.number().int().min(1).max(10).default(1),tutorName:z.string().trim().min(2).max(140),phone:z.string().trim().min(8).max(40),street:z.string().trim().min(3).max(220),neighborhood:z.string().trim().min(2).max(140),dogCount:z.coerce.number().int().min(0).max(30).default(0),catCount:z.coerce.number().int().min(0).max(30).default(0),birdCount:z.coerce.number().int().min(0).max(30).default(0),hamsterCount:z.coerce.number().int().min(0).max(30).default(0),guineaPigCount:z.coerce.number().int().min(0).max(30).default(0),fishCount:z.coerce.number().int().min(0).max(100).default(0),otherCount:z.coerce.number().int().min(0).max(30).default(0),petNames:z.string().trim().max(180).optional().default(''),otherAnimals:z.string().trim().max(120).optional().default(''),animalCount:z.coerce.number().int().min(1).max(100).optional(),animals:z.string().trim().max(300).optional(),notes:z.string().trim().max(1200).optional().default('')});
const adminBookingSchema=z.object({
  service:z.enum(['pet_sitter','pet_sitter_passeio','passeio','hospedagem','vacinacao']),
  dateMode:z.enum(['range','specific']).optional().default('range'),
  specificDates:z.array(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)).max(60).optional().default([]),
  specificSchedule:z.array(z.object({date:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),visits:z.coerce.number().int().min(1).max(10)})).max(60).optional().default([]),
  startDate:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  endDate:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  visits:z.coerce.number().int().min(1).max(10).default(1),
  tutorName:z.string().trim().min(2).max(140),
  phone:z.string().trim().min(8).max(40),
  street:z.string().trim().max(220).optional().default(''),
  neighborhood:z.string().trim().max(140).optional().default(''),
  dogCount:z.coerce.number().int().min(0).max(30).default(0),
  catCount:z.coerce.number().int().min(0).max(30).default(0),
  birdCount:z.coerce.number().int().min(0).max(30).default(0),
  hamsterCount:z.coerce.number().int().min(0).max(30).default(0),
  guineaPigCount:z.coerce.number().int().min(0).max(30).default(0),
  fishCount:z.coerce.number().int().min(0).max(100).default(0),
  otherCount:z.coerce.number().int().min(0).max(30).default(0),
  petNames:z.string().trim().max(180).optional().default(''),
  otherAnimals:z.string().trim().max(120).optional().default(''),
  animalCount:z.coerce.number().int().min(1).max(100).optional(),
  animals:z.string().trim().max(300).optional(),
  notes:z.string().trim().max(1200).optional().default(''),
  estimatedTotal:z.preprocess(v=>v===''||v==null?null:v,z.coerce.number().min(0).max(100000).nullable()),
  autoPrice:z.boolean().optional().default(true),
  source:z.enum(['site','whatsapp','instagram','telefone','presencial','outro']).default('whatsapp'),
  status:z.enum(['new','analyzing','confirmed','completed','cancelled']).optional().default('new')
});
function normalizeAnimals(p){
  const items=[['dogCount','cão(ães)'],['catCount','gato(s)'],['birdCount','ave(s)'],['hamsterCount','hamster(s)'],['guineaPigCount','porquinho(s)-da-índia'],['fishCount','peixe(s)'],['otherCount',p.otherAnimals||'outro(s)']];
  let total=items.reduce((sum,[key])=>sum+Number(p[key]||0),0);
  if(!total&&p.animalCount){total=Number(p.animalCount);if(['passeio','pet_sitter_passeio','hospedagem'].includes(p.service))p.dogCount=total;return{total,summary:p.animals||total+' animal(is)'};}
  const summary=items.filter(([key])=>Number(p[key]||0)>0).map(([key,label])=>p[key]+' '+label).join(', ')+(p.petNames?' — nomes: '+p.petNames:'');
  return{total,summary};
}
const bookingLimiter=rateLimit({windowMs:10*60*1000,limit:20,standardHeaders:true,legacyHeaders:false});
const loginLimiter=rateLimit({windowMs:15*60*1000,limit:10,standardHeaders:true,legacyHeaders:false,skipSuccessfulRequests:true});
function needDb(req,res,next){ if(!DB)return res.status(503).json({error:'Banco de dados não configurado.'}); next(); }
function needAuth(req,res,next){ if(!req.session.userId)return res.status(401).json({error:'Não autenticado.'}); next(); }
function csrf(req){ if(!req.session.csrfToken)req.session.csrfToken=crypto.randomBytes(24).toString('hex'); return req.session.csrfToken; }
function needCsrf(req,res,next){ if(!req.get('x-csrf-token')||req.get('x-csrf-token')!==req.session.csrfToken)return res.status(403).json({error:'Sessão expirada. Atualize a página.'}); next(); }
async function audit(req,action,type,id,metadata={}){ if(!DB)return; try{await pool.query('INSERT INTO cps_audit_log(user_id,action,entity_type,entity_id,metadata) VALUES($1,$2,$3,$4,$5)',[req.session.userId||null,action,type,id?String(id):null,metadata]);}catch(e){console.error('audit',e.message);} }
function mapBooking(r){ const sourceLabels={site:'Site',whatsapp:'WhatsApp',instagram:'Instagram',telefone:'Telefone',presencial:'Presencial',outro:'Outro'};const specific=normalizeSpecificDates(r.specific_dates||[]),schedule=normalizeSpecificSchedule(r.specific_schedule||[],specific,r.visits);return {id:r.id,service:r.service,serviceLabel:SERVICE[r.service]||r.service,dateMode:r.date_mode||'range',specificDates:specific,specificSchedule:schedule,startDate:r.start_date,endDate:r.end_date,visits:r.visits,tutorName:r.tutor_name,phone:r.phone,street:r.street,neighborhood:r.neighborhood,animalCount:r.animal_count,animals:r.animals,notes:r.notes,estimatedTotal:r.estimated_total==null?null:Number(r.estimated_total),priceDetail:r.price_detail,status:r.status,statusLabel:STATUS[r.status]||r.status,source:r.source||'site',sourceLabel:sourceLabels[r.source]||r.source||'Site',whatsappSent:r.whatsapp_sent,calendarLinked:Boolean(r.calendar_event_id),createdAt:r.created_at}; }

app.get('/api/health',async(_req,res)=>{let db=false;if(DB){try{await pool.query('SELECT 1');db=true}catch{}}res.json({ok:true,db,version:'2.1.0'})});
app.post('/api/bookings',bookingLimiter,needDb,async(req,res)=>{try{
  const parsed=bookingSchema.parse(req.body),resolved=resolveBookingDates(parsed),animalInfo=normalizeAnimals(parsed),p={...parsed,...resolved,animalCount:animalInfo.total,animals:animalInfo.summary};if(['hospedagem','vacinacao'].includes(p.service)){p.dateMode='range';p.specificDates=[];p.specificSchedule=[]}
  if(p.animalCount<1)return res.status(400).json({error:'Informe pelo menos um animal.'});
  if(['passeio','pet_sitter_passeio'].includes(p.service)&&p.dogCount<1)return res.status(400).json({error:'Para passeio, informe pelo menos um cão.'});
  const today=new Date();today.setHours(0,0,0,0);
  if((p.dateMode==='specific'&&!p.specificDates.length)||d(p.startDate)<today||d(p.endDate)<d(p.startDate))return res.status(400).json({error:'Confira as datas informadas.'});
  const requestId=z.string().uuid().optional().parse(req.body.requestId);
  if(requestId){const existing=await pool.query('SELECT * FROM cps_bookings WHERE id=$1',[requestId]);if(existing.rowCount){const saved=mapBooking(existing.rows[0]);if(saved.phone!==p.phone||saved.tutorName!==p.tutorName||saved.service!==p.service||saved.startDate!==p.startDate||saved.endDate!==p.endDate)return res.status(409).json({error:'A solicitação anterior já foi registrada. Atualize a página para enviar outra.'});return res.json({ok:true,id:saved.id,total:saved.estimatedTotal,priceDetail:saved.priceDetail,customerWhatsAppUrl:'https://wa.me/'+WIFE_WHATSAPP+'?text='+encodeURIComponent(customerBookingMsg(saved))})}}
  const price=calc(p.service,p.startDate,p.endDate,p.visits,p),id=requestId||crypto.randomUUID(),b={...p,id,estimatedTotal:price.total,priceDetail:price.detail};
  await pool.query('INSERT INTO cps_bookings(id,service,date_mode,specific_dates,specific_schedule,start_date,end_date,visits,tutor_name,phone,street,neighborhood,animal_count,animals,notes,estimated_total,price_detail,client_profile_id) VALUES($1,$2,$3,$4::jsonb,$5::jsonb,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,(SELECT id FROM cps_client_profiles WHERE phone=regexp_replace($10::varchar,\'[^0-9]\',\'\',\'g\'))) ON CONFLICT (id) DO NOTHING',[id,p.service,p.dateMode,JSON.stringify(p.specificDates),JSON.stringify(p.specificSchedule),p.startDate,p.endDate,p.visits,p.tutorName,p.phone,p.street,p.neighborhood,p.animalCount,p.animals,p.notes,price.total,price.detail]);
  const customerWhatsAppUrl='https://wa.me/'+WIFE_WHATSAPP+'?text='+encodeURIComponent(customerBookingMsg(b));
  res.status(201).json({ok:true,id,total:price.total,priceDetail:price.detail,customerWhatsAppUrl});
  sendBookingEmail(b).then(sent=>pool.query('UPDATE cps_bookings SET email_sent=$1 WHERE id=$2',[sent,id])).catch(e=>console.error('Email:',e.message));
}catch(e){
  if(e instanceof z.ZodError){const field=e.issues?.[0]?.path?.[0];const messages={service:'Selecione o serviço.',startDate:'Informe a data inicial.',endDate:'Informe a data final.',visits:'Confira a quantidade de visitas por dia.',tutorName:'Informe o nome completo do tutor.',phone:'Informe um telefone/WhatsApp válido.',street:'Informe a rua e o número.',neighborhood:'Informe o bairro.',dogCount:'Confira a quantidade de cães.',catCount:'Confira a quantidade de gatos.',birdCount:'Confira a quantidade de aves.',hamsterCount:'Confira a quantidade de hamsters.',guineaPigCount:'Confira a quantidade de porquinhos-da-índia.',fishCount:'Confira a quantidade de peixes.',otherCount:'Confira a quantidade de outros animais.',notes:'Confira as observações.'};return res.status(400).json({error:messages[field]||'Confira os dados informados.',field});}
  console.error(e);res.status(500).json({error:'Não foi possível salvar a solicitação agora.'});
}});

app.post('/api/setup',needDb,async(req,res)=>{try{
  const configured=await pool.query('SELECT COUNT(*)::int AS n FROM cps_users WHERE active=TRUE');
  if(Number(configured.rows[0].n)>0)return res.status(409).json({error:'A configuração inicial já foi concluída.'});
  const token=String(req.body.setupToken||'');
  if(!process.env.SETUP_TOKEN||token!==process.env.SETUP_TOKEN)return res.status(403).json({error:'Código de configuração inválido.'});
  const lp=String(req.body.luanPassword||''),ip=String(req.body.isabelaPassword||'');
  if(lp.length<10||ip.length<10)return res.status(400).json({error:'Use senhas com pelo menos 10 caracteres.'});
  const lhash=await bcrypt.hash(lp,12),ihash=await bcrypt.hash(ip,12);
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    await client.query("INSERT INTO cps_users(name,email,password_hash,role) VALUES('Luan',$1,$2,'admin')",[process.env.ADMIN_EMAIL||'luanmagalhaes2464@gmail.com',lhash]);
    await client.query("INSERT INTO cps_users(name,email,password_hash,role) VALUES('Isabela',$1,$2,'admin')",[process.env.SECOND_ADMIN_EMAIL||'belaisapr@gmail.com',ihash]);
    await client.query('COMMIT');
  }catch(e){await client.query('ROLLBACK');throw e}finally{client.release()}
  res.status(201).json({ok:true});
}catch(e){console.error(e);res.status(500).json({error:'Não foi possível criar os acessos.'})}});

app.post('/api/auth/login',loginLimiter,needDb,async(req,res)=>{const email=text(req.body.email,200).toLowerCase(),password=String(req.body.password||'').slice(0,300);if(!email||!password)return res.status(400).json({error:'Informe e-mail e senha.'});const q=await pool.query('SELECT id,name,email,password_hash,role,active FROM cps_users WHERE email=$1',[email]),u=q.rows[0];if(!u||!u.active||!(await bcrypt.compare(password,u.password_hash)))return res.status(401).json({error:'E-mail ou senha inválidos.'});req.session.regenerate(err=>{if(err)return res.status(500).json({error:'Falha ao iniciar sessão.'});req.session.userId=u.id;req.session.csrfToken=crypto.randomBytes(24).toString('hex');res.json({ok:true,user:{id:u.id,name:u.name,email:u.email,role:u.role},csrfToken:req.session.csrfToken});});});
app.get('/api/auth/me',needAuth,needDb,async(req,res)=>{const q=await pool.query('SELECT id,name,email,role FROM cps_users WHERE id=$1 AND active=TRUE',[req.session.userId]);if(!q.rowCount)return req.session.destroy(()=>res.status(401).json({error:'Sessão inválida.'}));res.json({user:q.rows[0],csrfToken:csrf(req)});});
app.post('/api/auth/logout',needAuth,needCsrf,(req,res)=>req.session.destroy(()=>{res.clearCookie('cps.sid');res.json({ok:true})}));
app.post('/api/auth/change-password',needAuth,needCsrf,needDb,async(req,res)=>{const current=String(req.body.currentPassword||''),next=String(req.body.newPassword||'');if(next.length<10)return res.status(400).json({error:'A nova senha deve ter pelo menos 10 caracteres.'});const q=await pool.query('SELECT password_hash FROM cps_users WHERE id=$1',[req.session.userId]);if(!q.rowCount||!(await bcrypt.compare(current,q.rows[0].password_hash)))return res.status(400).json({error:'Senha atual incorreta.'});await pool.query('UPDATE cps_users SET password_hash=$1,updated_at=NOW() WHERE id=$2',[await bcrypt.hash(next,12),req.session.userId]);await audit(req,'change_password','user',req.session.userId);res.json({ok:true});});


function workByMonth(orders,from,to){
 const result=new Map();
 for(const b of orders){
  const first=String(b.start_date).slice(0,10),last=String(b.end_date).slice(0,10);
  let entries=[];
  if(b.date_mode==='specific'&&Array.isArray(b.specific_dates)&&b.specific_dates.length){
   entries=normalizeSpecificSchedule(b.specific_schedule||[],b.specific_dates,b.visits).map(x=>({date:x.date,count:['pet_sitter','pet_sitter_passeio'].includes(b.service)?x.visits:1}));
  }else{
   let end=b.service==='hospedagem'?addIsoDays(last,-1):last;
   if(b.service==='vacinacao'||end<first)end=first;
   for(let current=first;current<=end&&entries.length<1100;current=addIsoDays(current,1)){
    entries.push({date:current,count:['pet_sitter','pet_sitter_passeio'].includes(b.service)?Math.max(1,Number(b.visits||1)):1});
   }
  }
  const total=entries.reduce((n,e)=>n+e.count,0)||1,price=Number(b.estimated_total||0);
  for(const item of entries){
   if((from&&item.date<from)||(to&&item.date>to))continue;
   const key=item.date.slice(0,7);
   if(!result.has(key))result.set(key,{month:key,units:0,value:0,bookingIds:new Set()});
   const target=result.get(key);
   target.units+=item.count;target.value+=price*item.count/total;target.bookingIds.add(b.id);
  }
 }
 return [...result.values()].sort((a,b)=>a.month.localeCompare(b.month)).map(x=>({month:x.month,units:x.units,bookings:x.bookingIds.size,value:Math.round(x.value*100)/100}));
}
app.get('/api/admin/clients',needAuth,needDb,async(_req,res)=>{try{
 const q=await pool.query(`
  WITH contacts AS (
   SELECT b.*,regexp_replace(b.phone,'[^0-9]','','g') AS digits FROM cps_bookings b
  ), identified AS (
   SELECT c.*,COALESCE(p.id::text,c.digits) AS contact_id,
    p.name AS profile_name,p.phone AS profile_phone,p.street AS profile_street,p.neighborhood AS profile_neighborhood
   FROM contacts c LEFT JOIN cps_client_profiles p
    ON (c.client_profile_id=p.id OR (c.client_profile_id IS NULL AND c.digits=p.phone))
   WHERE length(c.digits)>=8 OR c.client_profile_id IS NOT NULL
  ), ranked AS (
   SELECT *,ROW_NUMBER() OVER(PARTITION BY contact_id ORDER BY start_date DESC,updated_at DESC,id) rownum,
    COUNT(*) FILTER(WHERE status IN ('confirmed','completed')) OVER(PARTITION BY contact_id) total_services,
    MAX(end_date) FILTER(WHERE status='completed') OVER(PARTITION BY contact_id) last_service,
    FIRST_VALUE(CASE WHEN service='hospedagem' THEN '' ELSE street END) OVER(PARTITION BY contact_id ORDER BY (service='hospedagem'),start_date DESC,updated_at DESC,id) contact_street,
    FIRST_VALUE(CASE WHEN service='hospedagem' THEN '' ELSE neighborhood END) OVER(PARTITION BY contact_id ORDER BY (service='hospedagem'),start_date DESC,updated_at DESC,id) contact_neighborhood
   FROM identified
  )
  SELECT contact_id,COALESCE(profile_name,tutor_name) AS name,COALESCE(profile_phone,phone) AS phone,
   COALESCE(profile_street,contact_street) AS street,COALESCE(profile_neighborhood,contact_neighborhood) AS neighborhood,
   animals,animal_count,total_services,last_service
  FROM ranked WHERE rownum=1
  ORDER BY total_services DESC,last_service DESC NULLS LAST,name ASC LIMIT 500`);
 res.json({clients:q.rows.map(x=>({id:x.contact_id,name:x.name,phone:x.phone,street:x.street,neighborhood:x.neighborhood,animals:x.animals,animalCount:Number(x.animal_count),bookings:Number(x.total_services),lastService:x.last_service}))});
}catch(err){console.error('Clients',err);res.status(500).json({error:'Não foi possível carregar pessoas.'})}});

const clientProfileSchema=z.object({
 name:z.string().trim().min(2).max(140),
 phone:z.string().trim().max(40).transform(phone).refine(v=>v.length>=8&&v.length<=15),
 street:z.string().trim().max(220),
 neighborhood:z.string().trim().max(140)
});
app.put('/api/admin/clients/:id',needAuth,needCsrf,needDb,async(req,res)=>{
 const parsed=clientProfileSchema.safeParse(req.body),id=req.params.id;
 const isProfile=z.string().uuid().safeParse(id).success;
 if(!parsed.success||(!isProfile&&!/^\d{8,40}$/.test(id)))return res.status(400).json({error:'Confira o nome, telefone (8 a 15 dígitos) e endereço.'});
 const p=parsed.data;
 let db;
 try{
  db=await pool.connect();
  await db.query('BEGIN');
  await db.query('LOCK TABLE cps_bookings, cps_client_profiles IN SHARE ROW EXCLUSIVE MODE');
  let oldPhone=id,profileId=id;
  if(isProfile){
   const found=await db.query('SELECT phone FROM cps_client_profiles WHERE id=$1',[id]);
   if(!found.rowCount){await db.query('ROLLBACK');return res.status(404).json({error:'Cadastro não encontrado. Atualize a lista.'})}
   oldPhone=found.rows[0].phone;
  }else{
   const found=await db.query("SELECT 1 FROM cps_bookings WHERE client_profile_id IS NULL AND regexp_replace(phone,'[^0-9]','','g')=$1 LIMIT 1",[id]);
   const existing=await db.query('SELECT 1 FROM cps_client_profiles WHERE phone=$1',[id]);
   if(!found.rowCount||existing.rowCount){await db.query('ROLLBACK');return res.status(409).json({error:'Cadastro alterado. Atualize a lista de pessoas.'})}
   profileId=crypto.randomUUID();
  }
  const conflict=await db.query('SELECT 1 FROM cps_client_profiles WHERE phone=$1 AND id<>$2',[p.phone,profileId]);
  const unassigned=p.phone!==oldPhone?await db.query("SELECT 1 FROM cps_bookings WHERE client_profile_id IS NULL AND regexp_replace(phone,'[^0-9]','','g')=$1 LIMIT 1",[p.phone]):{rowCount:0};
  if(conflict.rowCount||unassigned.rowCount){await db.query('ROLLBACK');return res.status(409).json({error:'Este telefone já está associado a outro cadastro. Confira antes de salvar.'})}
  if(isProfile)await db.query('UPDATE cps_client_profiles SET name=$1,phone=$2,street=$3,neighborhood=$4,updated_at=NOW() WHERE id=$5',[p.name,p.phone,p.street,p.neighborhood,profileId]);
  else await db.query('INSERT INTO cps_client_profiles(name,phone,street,neighborhood,id) VALUES($1,$2,$3,$4,$5)',[p.name,p.phone,p.street,p.neighborhood,profileId]);
  await db.query("UPDATE cps_bookings SET client_profile_id=$1 WHERE client_profile_id IS NULL AND regexp_replace(phone,'[^0-9]','','g')=$2",[profileId,oldPhone]);
  await db.query('COMMIT');
  await audit(req,'update_client_profile','client',profileId,{});
  res.json({ok:true,id:profileId});
 }catch(err){
  if(db)await db.query('ROLLBACK').catch(()=>{});
  console.error('Update client profile',err);res.status(500).json({error:'Não foi possível salvar o cadastro.'});
 }finally{if(db)db.release()}
});

app.get('/api/admin/dashboard',needAuth,needDb,async(req,res)=>{try{
  const validDate=v=>/^\d{4}-\d{2}-\d{2}$/.test(String(v||''))?String(v):null;
  const from=validDate(req.query.from),to=validDate(req.query.to);
  const service=SERVICE[req.query.service]?String(req.query.service):null;
  const args=[from,to,service];
  const summarySql=`
    SELECT
      COALESCE((SELECT SUM(p.amount) FROM cps_payments p LEFT JOIN cps_bookings b ON b.id=p.booking_id
        WHERE ($1::date IS NULL OR p.paid_at >= $1::date) AND ($2::date IS NULL OR p.paid_at <= $2::date)
        AND ($3::text IS NULL OR b.service=$3::text)),0) received,
      COALESCE((SELECT SUM(e.amount) FROM cps_expenses e
        WHERE ($1::date IS NULL OR e.occurred_at >= $1::date) AND ($2::date IS NULL OR e.occurred_at <= $2::date)),0) expenses,
      COALESCE((SELECT SUM(COALESCE(b.estimated_total,0))
        FROM cps_bookings b
        WHERE b.status='confirmed' AND ($1::date IS NULL OR b.end_date >= $1::date)
        AND ($2::date IS NULL OR b.start_date <= $2::date) AND ($3::text IS NULL OR b.service=$3::text)),0) receivable,
      COALESCE((SELECT SUM(b.estimated_total) FROM cps_bookings b
        WHERE b.status IN ('confirmed','completed') AND ($1::date IS NULL OR b.end_date >= $1::date)
        AND ($2::date IS NULL OR b.start_date <= $2::date) AND ($3::text IS NULL OR b.service=$3::text)),0) contracted,
      (SELECT COUNT(*) FROM cps_bookings b
        WHERE ($1::date IS NULL OR b.end_date >= $1::date) AND ($2::date IS NULL OR b.start_date <= $2::date)
        AND ($3::text IS NULL OR b.service=$3::text)) bookings,
      (SELECT COUNT(DISTINCT COALESCE(b.client_profile_id::text,p.id::text,regexp_replace(b.phone,'[^0-9]','','g'))) FROM cps_bookings b LEFT JOIN cps_client_profiles p ON b.client_profile_id IS NULL AND p.phone=regexp_replace(b.phone,'[^0-9]','','g')
        WHERE ($1::date IS NULL OR b.end_date >= $1::date) AND ($2::date IS NULL OR b.start_date <= $2::date)
        AND ($3::text IS NULL OR b.service=$3::text)) clients`;
  const monthSql=`
 SELECT id,service,date_mode,specific_dates,specific_schedule,start_date,end_date,visits,estimated_total
 FROM cps_bookings b WHERE status='completed'
 AND ($1::date IS NULL OR b.end_date >= $1::date)
 AND ($2::date IS NULL OR b.start_date <= $2::date)
 AND ($3::text IS NULL OR b.service=$3::text)
 ORDER BY start_date`;
   const bookingCountSql=`
    SELECT service,COUNT(*) bookings FROM cps_bookings b
    WHERE ($1::date IS NULL OR b.end_date >= $1::date) AND ($2::date IS NULL OR b.start_date <= $2::date)
      AND ($3::text IS NULL OR b.service=$3::text)
    GROUP BY service`;
  const revenueSql=`
    SELECT COALESCE(b.service,'unlinked') service,COALESCE(SUM(p.amount),0) received
    FROM cps_payments p LEFT JOIN cps_bookings b ON b.id=p.booking_id
    WHERE ($1::date IS NULL OR p.paid_at >= $1::date) AND ($2::date IS NULL OR p.paid_at <= $2::date)
      AND ($3::text IS NULL OR b.service=$3::text)
    GROUP BY COALESCE(b.service,'unlinked')`;
  const recentSql=`
    SELECT * FROM cps_bookings b
    WHERE ($1::date IS NULL OR b.end_date >= $1::date) AND ($2::date IS NULL OR b.start_date <= $2::date)
      AND ($3::text IS NULL OR b.service=$3::text)
    ORDER BY start_date DESC,created_at DESC`;
  const [s,m,bc,rv,r]=await Promise.all([
    pool.query(summarySql,args),pool.query(monthSql,args),pool.query(bookingCountSql,args),pool.query(revenueSql,args),pool.query(recentSql,args)
  ]);
  const x=s.rows[0], counts=new Map(bc.rows.map(v=>[v.service,Number(v.bookings)])), revenues=new Map(rv.rows.map(v=>[v.service,Number(v.received)]));
  const keys=new Set([...counts.keys(),...revenues.keys()]);
  const byService=[...keys].filter(k=>k!=='unlinked').map(k=>({service:k,serviceLabel:SERVICE[k]||k,bookings:counts.get(k)||0,received:revenues.get(k)||0})).sort((a,b)=>b.received-a.received);
  if(revenues.has('unlinked'))byService.push({service:'unlinked',serviceLabel:'Recebimento sem vínculo',bookings:0,received:revenues.get('unlinked')||0});
  res.json({filter:{from,to,service},summary:{received:Number(x.received),expenses:Number(x.expenses),receivable:Number(x.receivable),contracted:Number(x.contracted),bookings:Number(x.bookings)},monthly:workByMonth(m.rows,from,to),byService,recent:r.rows.map(mapBooking)});
}catch(e){console.error(e);res.status(500).json({error:'Não foi possível carregar o dashboard.'})}});
app.get('/api/admin/calendar-events',needAuth,needDb,async(req,res)=>{try{
  const validDate=v=>/^\d{4}-\d{2}-\d{2}$/.test(String(v||''))?String(v):null;
  const from=validDate(req.query.from),to=validDate(req.query.to);
  const service=SERVICE[req.query.service]?String(req.query.service):null;
  const source=['site','whatsapp','instagram','telefone','presencial','outro'].includes(String(req.query.source||''))?String(req.query.source):null;
  const requestedStatus=String(req.query.status||'active');
  const allowedStatus=STATUS_KEYS.includes(requestedStatus)?requestedStatus:null;
  const q=await pool.query(`SELECT * FROM cps_bookings b
    WHERE ($1::date IS NULL OR b.end_date >= $1::date)
      AND ($2::date IS NULL OR b.start_date < $2::date)
      AND ($3::text IS NULL OR b.service=$3::text)
      AND ($4::text IS NULL OR b.source=$4::text)
      AND (CASE WHEN $5::text='active' THEN b.status IN ('confirmed','completed')
                WHEN $5::text='all' THEN TRUE
                ELSE b.status=$5::text END)
    ORDER BY b.start_date,b.created_at`,[from,to,service,source,allowedStatus||(['active','all'].includes(requestedStatus)?requestedStatus:'active')]);
  const events=[];
  for(const row of q.rows){
    const b=mapBooking(row),base={booking:b,service:b.service,status:b.status,source:b.source};
    const make=(date,visits=null,endDate=null)=>events.push({
      id:b.id+(date?'-'+date:''),
      title:b.tutorName+' • '+b.serviceLabel+(visits&&['pet_sitter','pet_sitter_passeio'].includes(b.service)?' ('+visits+' visita'+(visits>1?'s':'')+')':''),
      start:date||String(b.startDate).slice(0,10),
      end:endDate||addIsoDays(date||String(b.startDate).slice(0,10),1),
      allDay:true,
      extendedProps:base
    });
    if(b.service==='hospedagem'){
      make(String(b.startDate).slice(0,10),null,addIsoDays(String(b.endDate).slice(0,10),1));
    }else if(b.dateMode==='specific'&&b.specificDates.length){
      const schedule=normalizeSpecificSchedule(b.specificSchedule,b.specificDates,b.visits);
      for(const day of b.specificDates){make(day,schedule.find(x=>x.date===day)?.visits||b.visits)}
    }else if(['pet_sitter','pet_sitter_passeio','passeio'].includes(b.service)){
      let day=String(b.startDate).slice(0,10),last=String(b.endDate).slice(0,10),guard=0;
      while(day<=last&&guard<100){make(day,['pet_sitter','pet_sitter_passeio'].includes(b.service)?b.visits:null);day=addIsoDays(day,1);guard++}
    }else{
      make(String(b.startDate).slice(0,10));
    }
  }
  res.json({events});
}catch(e){console.error('Calendar events:',e);res.status(500).json({error:'Não foi possível carregar a agenda.'})}});

app.post('/api/admin/bookings',needAuth,needCsrf,needDb,async(req,res)=>{try{
  const parsed=adminBookingSchema.parse(req.body),resolved=resolveBookingDates(parsed),animalInfo=normalizeAnimals(parsed),p={...parsed,...resolved,animalCount:animalInfo.total,animals:animalInfo.summary};if(['hospedagem','vacinacao'].includes(p.service)){p.dateMode='range';p.specificDates=[];p.specificSchedule=[]}
  if(d(p.endDate)<d(p.startDate))return res.status(400).json({error:'A data final deve ser igual ou posterior à inicial.'});
  if(p.animalCount<1)return res.status(400).json({error:'Informe pelo menos um animal.'});
  if(['passeio','pet_sitter_passeio'].includes(p.service)&&p.dogCount<1)return res.status(400).json({error:'Para passeio, informe pelo menos um cão.'});
  if(p.service!=='hospedagem'&&(!p.street||!p.neighborhood))return res.status(400).json({error:'Informe rua e bairro para este serviço.'});
  if(p.service==='hospedagem'){p.street='Hospedagem no Casal Pet Sitter';p.neighborhood='Viçosa'}
  if(!['pet_sitter','pet_sitter_passeio'].includes(p.service))p.visits=1;
  const automatic=calc(p.service,p.startDate,p.endDate,p.visits,p);
  const estimatedTotal=p.autoPrice?automatic.total:p.estimatedTotal;
  const priceDetail=p.autoPrice?automatic.detail:(estimatedTotal==null?'Valor a confirmar — registro administrativo':'Valor ajustado manualmente no administrativo');
  const id=crypto.randomUUID();
  let calendarEventId=null,paymentCreated=false;
  await pool.query('INSERT INTO cps_bookings(id,service,date_mode,specific_dates,specific_schedule,start_date,end_date,visits,tutor_name,phone,street,neighborhood,animal_count,animals,notes,estimated_total,price_detail,status,source,client_profile_id) VALUES($1,$2,$3,$4::jsonb,$5::jsonb,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,(SELECT id FROM cps_client_profiles WHERE phone=regexp_replace($10::varchar,\'[^0-9]\',\'\',\'g\')))',[id,p.service,p.dateMode,JSON.stringify(p.specificDates),JSON.stringify(p.specificSchedule),p.startDate,p.endDate,p.visits,p.tutorName,p.phone,p.street,p.neighborhood,p.animalCount,p.animals,p.notes,estimatedTotal,priceDetail,p.status,p.source]);
  let row=(await pool.query('SELECT * FROM cps_bookings WHERE id=$1',[id])).rows[0];
  if(['confirmed','completed'].includes(p.status)){
    try{
      const b=mapBooking(row);
      calendarEventId=await createCalendar({...b,startDate:String(b.startDate).slice(0,10),endDate:String(b.endDate).slice(0,10)});
      if(calendarEventId){row=(await pool.query('UPDATE cps_bookings SET calendar_event_id=$1,updated_at=NOW() WHERE id=$2 RETURNING *',[calendarEventId,id])).rows[0]}
    }catch(e){console.error('Manual booking calendar:',e.message)}
  }
  if(p.status==='completed'&&estimatedTotal!=null&&Number(estimatedTotal)>0){
    await pool.query("INSERT INTO cps_payments(id,booking_id,amount,method,note,created_by) VALUES($1,$2,$3,'pix','Recebimento via Pix registrado ao criar atendimento concluído',$4)",[crypto.randomUUID(),id,estimatedTotal,req.session.userId]);paymentCreated=true;
  }
  await audit(req,'create_manual_booking','booking',id,{source:p.source,status:p.status,autoPrice:p.autoPrice,paymentCreated,calendarLinked:Boolean(calendarEventId)});
  res.status(201).json({booking:mapBooking(row),paymentCreated,calendarLinked:Boolean(calendarEventId)});
}catch(e){
  if(e instanceof z.ZodError)return res.status(400).json({error:'Confira os dados do atendimento.'});
  console.error('Create manual booking:',e);res.status(500).json({error:'Não foi possível adicionar o atendimento.'});
}});

app.put('/api/admin/bookings/:id',needAuth,needCsrf,needDb,async(req,res)=>{try{
  if(!z.string().uuid().safeParse(req.params.id).success)return res.status(400).json({error:'Atendimento inválido.'});
  const parsed=adminBookingSchema.omit({status:true}).parse(req.body),resolved=resolveBookingDates(parsed),animalInfo=normalizeAnimals(parsed),p={...parsed,...resolved,animalCount:animalInfo.total,animals:animalInfo.summary};if(['hospedagem','vacinacao'].includes(p.service)){p.dateMode='range';p.specificDates=[];p.specificSchedule=[]}
  if(d(p.endDate)<d(p.startDate))return res.status(400).json({error:'A data final deve ser igual ou posterior à inicial.'});
  if(p.animalCount<1)return res.status(400).json({error:'Informe pelo menos um animal.'});
  if(['passeio','pet_sitter_passeio'].includes(p.service)&&p.dogCount<1)return res.status(400).json({error:'Para passeio, informe pelo menos um cão.'});
  if(p.service!=='hospedagem'&&(!p.street||!p.neighborhood))return res.status(400).json({error:'Informe rua e bairro para este serviço.'});
  if(p.service==='hospedagem'){p.street='Hospedagem no Casal Pet Sitter';p.neighborhood='Viçosa'}
  if(!['pet_sitter','pet_sitter_passeio'].includes(p.service))p.visits=1;
  const automatic=calc(p.service,p.startDate,p.endDate,p.visits,p);
  const estimatedTotal=p.autoPrice?automatic.total:p.estimatedTotal;
  const priceDetail=p.autoPrice?automatic.detail:(estimatedTotal==null?'Valor a confirmar — editado no administrativo':'Valor ajustado manualmente no administrativo');
  const found=await pool.query('SELECT * FROM cps_bookings WHERE id=$1',[req.params.id]);
  if(!found.rowCount)return res.status(404).json({error:'Atendimento não encontrado.'});
  const previous=found.rows[0];
  if(previous.calendar_event_id){
    try{const removed=await deleteCalendarEvent(previous.calendar_event_id);if(!removed)return res.status(502).json({error:'Não foi possível atualizar porque a integração com a agenda não está disponível no momento.'})}catch(e){console.error('Edit booking calendar delete:',e.message);return res.status(502).json({error:'Não foi possível atualizar porque o evento atual da agenda não pôde ser removido. Verifique a integração e tente novamente.'})}
  }
  let row=(await pool.query('UPDATE cps_bookings SET service=$1,date_mode=$2,specific_dates=$3::jsonb,specific_schedule=$4::jsonb,start_date=$5,end_date=$6,visits=$7,tutor_name=$8,phone=$9,street=$10,neighborhood=$11,animal_count=$12,animals=$13,notes=$14,estimated_total=$15,price_detail=$16,source=$17,calendar_event_id=NULL,updated_at=NOW() WHERE id=$18 RETURNING *',[p.service,p.dateMode,JSON.stringify(p.specificDates),JSON.stringify(p.specificSchedule),p.startDate,p.endDate,p.visits,p.tutorName,p.phone,p.street,p.neighborhood,p.animalCount,p.animals,p.notes,estimatedTotal,priceDetail,p.source,req.params.id])).rows[0];
  let calendarLinked=false;
  if(['confirmed','completed'].includes(row.status)){
    try{
      const b=mapBooking(row),eventId=await createCalendar({...b,startDate:String(b.startDate).slice(0,10),endDate:String(b.endDate).slice(0,10)});
      if(eventId){row=(await pool.query('UPDATE cps_bookings SET calendar_event_id=$1,updated_at=NOW() WHERE id=$2 RETURNING *',[eventId,req.params.id])).rows[0];calendarLinked=true}
    }catch(e){console.error('Edit booking calendar create:',e.message)}
  }
  await audit(req,'edit_booking','booking',req.params.id,{source:p.source,autoPrice:p.autoPrice,calendarLinked});
  res.json({booking:mapBooking(row),calendarLinked,financeUnchanged:row.status==='completed'});
}catch(e){
  if(e instanceof z.ZodError)return res.status(400).json({error:'Confira os dados editados do atendimento.'});
  console.error('Edit booking:',e);res.status(500).json({error:'Não foi possível salvar as alterações.'});
}});

app.get('/api/admin/bookings',needAuth,needDb,async(req,res)=>{const st=text(req.query.status,30),search=text(req.query.search,100),month=text(req.query.month,30),params=[],where=[];if(month){if(!/^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(month))return res.status(400).json({error:'Selecione um mês e ano válidos.'});params.push(month+'-01');const first='$'+params.length+'::date';params.push(month+'-%');const pattern='$'+params.length;where.push(`(CASE WHEN date_mode='specific' AND jsonb_array_length(specific_dates)>0 THEN EXISTS (SELECT 1 FROM jsonb_array_elements_text(specific_dates) AS d(day) WHERE d.day LIKE ${pattern}) ELSE end_date >= ${first} AND start_date < (${first} + INTERVAL '1 month') END)`)}if(st&&STATUS_KEYS.includes(st)){params.push(st);where.push('status=$'+params.length)}if(search){params.push('%'+search+'%');where.push('(tutor_name ILIKE $'+params.length+' OR phone ILIKE $'+params.length+' OR animals ILIKE $'+params.length+')')}const q=await pool.query('SELECT * FROM cps_bookings '+(where.length?'WHERE '+where.join(' AND '):'')+' ORDER BY start_date DESC,created_at DESC LIMIT 500',params);res.json({bookings:q.rows.map(mapBooking)});});
app.patch('/api/admin/bookings/:id',needAuth,needCsrf,needDb,async(req,res)=>{
  const st=text(req.body.status,30);
  if(!STATUS_KEYS.includes(st)||!z.string().uuid().safeParse(req.params.id).success)return res.status(400).json({error:'Atendimento ou status inválido.'});
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    const found=await client.query('SELECT * FROM cps_bookings WHERE id=$1 FOR UPDATE',[req.params.id]);
    if(!found.rowCount){await client.query('ROLLBACK');return res.status(404).json({error:'Atendimento não encontrado.'})}
    let paymentCreated=false;
    if(st==='completed'&&found.rows[0].status!=='completed'&&found.rows[0].estimated_total!=null){
      const paid=await client.query('SELECT COALESCE(SUM(amount),0) total FROM cps_payments WHERE booking_id=$1',[req.params.id]);
      const balance=Math.max(0,Number(found.rows[0].estimated_total)-Number(paid.rows[0].total));
      if(balance>0){await client.query("INSERT INTO cps_payments(id,booking_id,amount,method,note,created_by) VALUES($1,$2,$3,'pix','Recebimento via Pix registrado ao concluir o atendimento',$4)",[crypto.randomUUID(),req.params.id,balance,req.session.userId]);paymentCreated=true}
    }
    const q=await client.query('UPDATE cps_bookings SET status=$1,updated_at=NOW() WHERE id=$2 RETURNING *',[st,req.params.id]);
    await client.query('COMMIT');
    let row=q.rows[0],calendarLinked=Boolean(row.calendar_event_id);if(st==='confirmed'&&!row.calendar_event_id){try{const b=mapBooking(row),calendarEventId=await createCalendar({id:b.id,service:b.service,startDate:String(b.startDate).slice(0,10),endDate:String(b.endDate).slice(0,10),visits:b.visits,tutorName:b.tutorName,phone:b.phone,street:b.street,neighborhood:b.neighborhood,animalCount:b.animalCount,animals:b.animals,notes:b.notes,estimatedTotal:b.estimatedTotal,priceDetail:b.priceDetail});if(calendarEventId){const uq=await pool.query('UPDATE cps_bookings SET calendar_event_id=$1,updated_at=NOW() WHERE id=$2 RETURNING *',[calendarEventId,req.params.id]);row=uq.rows[0];calendarLinked=true}}catch(e){console.error('Calendar confirmation:',e.message)}}
    await audit(req,'update_booking_status','booking',req.params.id,{status:st,paymentCreated});
    res.json({booking:mapBooking(row),paymentCreated,calendarLinked});
  }catch(e){await client.query('ROLLBACK');throw e}finally{client.release()}
});
app.post('/api/admin/bookings/:id/calendar',needAuth,needCsrf,needDb,async(req,res)=>{try{
  if(!z.string().uuid().safeParse(req.params.id).success)return res.status(400).json({error:'Atendimento inválido.'});
  const found=await pool.query("SELECT * FROM cps_bookings WHERE id=$1 AND status IN ('confirmed','completed')",[req.params.id]);
  if(!found.rowCount)return res.status(404).json({error:'Confirme o atendimento antes de vinculá-lo à agenda.'});
  if(found.rows[0].calendar_event_id)return res.json({ok:true,calendarLinked:true});
  const b=mapBooking(found.rows[0]),eventId=await createCalendar({...b,startDate:String(b.startDate).slice(0,10),endDate:String(b.endDate).slice(0,10)});
  if(!eventId)return res.status(503).json({error:'A integração com o Google Agenda ainda não está configurada.'});
  await pool.query('UPDATE cps_bookings SET calendar_event_id=$1,updated_at=NOW() WHERE id=$2',[eventId,req.params.id]);
  await audit(req,'link_booking_calendar','booking',req.params.id);
  res.json({ok:true,calendarLinked:true});
}catch(e){console.error('Calendar retry:',e.message);res.status(502).json({error:'O Google Agenda recusou a vinculação. Autorize o calendário na guia Integrações e tente novamente.'})}});
app.delete('/api/admin/bookings/:id',needAuth,needCsrf,needDb,async(req,res)=>{try{
  if(!z.string().uuid().safeParse(req.params.id).success)return res.status(400).json({error:'Atendimento inválido.'});
  const found=await pool.query('SELECT id,tutor_name,service,status,calendar_event_id FROM cps_bookings WHERE id=$1',[req.params.id]);
  if(!found.rowCount)return res.status(404).json({error:'Atendimento não encontrado.'});
  const booking=found.rows[0];
  if(booking.calendar_event_id)await deleteCalendarEvent(booking.calendar_event_id);
  await audit(req,'delete_booking','booking',booking.id,{service:booking.service,status:booking.status,calendarRemoved:Boolean(booking.calendar_event_id)});
  await pool.query('DELETE FROM cps_bookings WHERE id=$1',[booking.id]);
  res.json({ok:true});
}catch(e){console.error('Delete booking:',e.message);res.status(502).json({error:'Não foi possível excluir com segurança. Se houver evento na agenda, confira a autorização do Google e tente novamente.'})}});
app.post('/api/admin/payments',needAuth,needCsrf,needDb,async(req,res)=>{const schema=z.object({bookingId:z.string().uuid().optional().or(z.literal('')),amount:z.coerce.number().positive().max(100000),method:z.literal('pix').optional().default('pix'),paidAt:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),note:z.string().trim().max(300).optional().default('')});try{const p=schema.parse(req.body),id=crypto.randomUUID();await pool.query('INSERT INTO cps_payments(id,booking_id,amount,method,paid_at,note,created_by) VALUES($1,$2,$3,$4,$5,$6,$7)',[id,p.bookingId||null,p.amount,'pix',p.paidAt,p.note,req.session.userId]);await audit(req,'create_payment','payment',id,{amount:p.amount,method:'pix'});res.status(201).json({ok:true,id});}catch(e){if(e instanceof z.ZodError)return res.status(400).json({error:'Confira os dados do recebimento.'});throw e}});
app.put('/api/admin/payments/:id',needAuth,needCsrf,needDb,async(req,res)=>{const schema=z.object({bookingId:z.string().uuid().optional().or(z.literal('')),amount:z.coerce.number().positive().max(100000),method:z.literal('pix').optional().default('pix'),paidAt:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),note:z.string().trim().max(300).optional().default('')});try{if(!z.string().uuid().safeParse(req.params.id).success)return res.status(400).json({error:'Recebimento inválido.'});const p=schema.parse(req.body);const q=await pool.query("UPDATE cps_payments SET booking_id=$1,amount=$2,method='pix',paid_at=$3,note=$4 WHERE id=$5 RETURNING id",[p.bookingId||null,p.amount,p.paidAt,p.note,req.params.id]);if(!q.rowCount)return res.status(404).json({error:'Recebimento não encontrado.'});await audit(req,'edit_payment','payment',req.params.id,{amount:p.amount});res.json({ok:true})}catch(e){if(e instanceof z.ZodError)return res.status(400).json({error:'Confira os dados do recebimento.'});throw e}});
app.delete('/api/admin/payments/:id',needAuth,needCsrf,needDb,async(req,res)=>{if(!z.string().uuid().safeParse(req.params.id).success)return res.status(400).json({error:'Recebimento inválido.'});const q=await pool.query('DELETE FROM cps_payments WHERE id=$1 RETURNING amount',[req.params.id]);if(!q.rowCount)return res.status(404).json({error:'Recebimento não encontrado.'});await audit(req,'delete_payment','payment',req.params.id,{amount:Number(q.rows[0].amount)});res.json({ok:true})});
app.post('/api/admin/expenses',needAuth,needCsrf,needDb,async(req,res)=>{const schema=z.object({amount:z.coerce.number().positive().max(100000),category:z.string().trim().min(2).max(100),occurredAt:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),note:z.string().trim().max(300).optional().default('')});try{const p=schema.parse(req.body),id=crypto.randomUUID();await pool.query('INSERT INTO cps_expenses(id,amount,category,occurred_at,note,created_by) VALUES($1,$2,$3,$4,$5,$6)',[id,p.amount,p.category,p.occurredAt,p.note,req.session.userId]);await audit(req,'create_expense','expense',id,{amount:p.amount,category:p.category});res.status(201).json({ok:true,id});}catch(e){if(e instanceof z.ZodError)return res.status(400).json({error:'Confira os dados da despesa.'});throw e}});
app.put('/api/admin/expenses/:id',needAuth,needCsrf,needDb,async(req,res)=>{const schema=z.object({amount:z.coerce.number().positive().max(100000),category:z.string().trim().min(2).max(100),occurredAt:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),note:z.string().trim().max(300).optional().default('')});try{if(!z.string().uuid().safeParse(req.params.id).success)return res.status(400).json({error:'Despesa inválida.'});const p=schema.parse(req.body);const q=await pool.query('UPDATE cps_expenses SET amount=$1,category=$2,occurred_at=$3,note=$4 WHERE id=$5 RETURNING id',[p.amount,p.category,p.occurredAt,p.note,req.params.id]);if(!q.rowCount)return res.status(404).json({error:'Despesa não encontrada.'});await audit(req,'edit_expense','expense',req.params.id,{amount:p.amount,category:p.category});res.json({ok:true})}catch(e){if(e instanceof z.ZodError)return res.status(400).json({error:'Confira os dados da despesa.'});throw e}});
app.delete('/api/admin/expenses/:id',needAuth,needCsrf,needDb,async(req,res)=>{if(!z.string().uuid().safeParse(req.params.id).success)return res.status(400).json({error:'Despesa inválida.'});const q=await pool.query('DELETE FROM cps_expenses WHERE id=$1 RETURNING amount,category',[req.params.id]);if(!q.rowCount)return res.status(404).json({error:'Despesa não encontrada.'});await audit(req,'delete_expense','expense',req.params.id,{amount:Number(q.rows[0].amount),category:q.rows[0].category});res.json({ok:true})});
app.get('/api/admin/integrations',needAuth,needDb,async(req,res)=>{const feedToken=process.env.CALENDAR_FEED_TOKEN||(process.env.SETUP_TOKEN?crypto.createHash('sha256').update(process.env.SETUP_TOKEN+':calendar').digest('hex').slice(0,32):'');const base=(req.headers['x-forwarded-proto']||req.protocol)+'://'+req.get('host'),apiEmail=Boolean(process.env.GOOGLE_EMAIL_WEBHOOK_URL&&process.env.GOOGLE_EMAIL_WEBHOOK_SECRET),smtpEmail=Boolean(process.env.SMTP_HOST&&process.env.SMTP_USER&&process.env.SMTP_PASS),calendarAutomatic=apiEmail||Boolean(process.env.GOOGLE_CALENDAR_ID&&process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL&&process.env.GOOGLE_PRIVATE_KEY);res.json({database:true,emailAutomatic:apiEmail||smtpEmail,emailProvider:apiEmail?'Gmail do Luan via Google HTTPS':(smtpEmail?'SMTP — bloqueado no plano gratuito do Render':'Não configurado'),emailApi:apiEmail,calendarAutomatic,googleCalendarApi:Boolean(process.env.GOOGLE_CALENDAR_ID&&process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL&&process.env.GOOGLE_PRIVATE_KEY),calendarFeed:Boolean(feedToken),calendarFeedUrl:feedToken?base+'/calendar/'+feedToken+'.ics':''})});
app.post('/api/admin/integrations/test-email',needAuth,needCsrf,async(req,res)=>{try{
  const sent=await deliverEmail({subject:'✅ Teste de e-mail — Casal Pet Sitter',text:'O alerta por e-mail está funcionando. As novas pré-reservas serão enviadas para vocês e continuarão salvas em Atendimentos. Para entrar na agenda, altere o status para Confirmada na Área do Casal.'});
  if(!sent)return res.status(400).json({error:'O envio de e-mail ainda não está configurado.'});
  await audit(req,'test_email','integration',process.env.GOOGLE_EMAIL_WEBHOOK_URL?'google_mail':'smtp');
  res.json({ok:true});
}catch(e){console.error('Email test:',e.message);res.status(502).json({error:process.env.GOOGLE_EMAIL_WEBHOOK_URL?'O Google recusou o envio. Confira a autorização do Gmail.':'O plano gratuito do Render bloqueia conexões SMTP. Conecte o envio pelo Google HTTPS.'})}});
app.post('/api/admin/integrations/check-calendar',needAuth,needCsrf,async(req,res)=>{try{
  const result=await calendarWebhook('calendar_check');
  if(!result)return res.status(400).json({error:'A integração com o Google Agenda ainda não está configurada.'});
  await audit(req,'check_calendar','integration','google_calendar');
  res.json({ok:true,calendarName:result.calendarName||'Agenda do Luan'});
}catch(e){console.error('Calendar check:',e.message);res.status(502).json({error:'O Google Agenda ainda não foi autorizado. Conclua a autorização e teste novamente.'})}});

app.get('/api/admin/vaccines',needAuth,needDb,async(req,res)=>{try{
  const [due,cards]=await Promise.all([
    pool.query(`SELECT p.pet_name,p.species,p.tutor_name,p.tutor_phone,p.public_token,v.vaccine_name,v.next_due_date
      FROM cps_vaccinations v JOIN cps_pets p ON p.id=v.pet_id
      WHERE v.next_due_date BETWEEN CURRENT_DATE AND CURRENT_DATE+30
      ORDER BY v.next_due_date,p.pet_name`),
    pool.query(`SELECT p.id,p.pet_name,p.species,p.tutor_name,p.tutor_phone,p.public_token,
      (SELECT vaccine_name FROM cps_vaccinations v WHERE v.pet_id=p.id ORDER BY application_date DESC,created_at DESC LIMIT 1) latest_vaccine,
      (SELECT next_due_date FROM cps_vaccinations v WHERE v.pet_id=p.id AND next_due_date IS NOT NULL ORDER BY next_due_date ASC LIMIT 1) next_due_date
      FROM cps_pets p ORDER BY p.updated_at DESC,p.created_at DESC LIMIT 500`)
  ]);
  res.json({
    due:due.rows.map(x=>{const msg='Olá, '+x.tutor_name+'! 🐾 Passando para lembrar que a próxima dose de '+x.vaccine_name+' do(a) '+x.pet_name+' está prevista para '+String(x.next_due_date).slice(0,10)+'. Você também pode consultar o cartão de vacina online: '+(req.headers['x-forwarded-proto']||req.protocol)+'://'+req.get('host')+'/cartao/'+x.public_token;return{petName:x.pet_name,species:x.species,tutorName:x.tutor_name,tutorPhone:x.tutor_phone,publicToken:x.public_token,vaccineName:x.vaccine_name,nextDueDate:x.next_due_date,whatsappUrl:'https://wa.me/'+phone(x.tutor_phone)+'?text='+encodeURIComponent(msg)}}),
    cards:cards.rows.map(x=>({petId:x.id,petName:x.pet_name,species:x.species,tutorName:x.tutor_name,tutorPhone:x.tutor_phone,publicToken:x.public_token,latestVaccine:x.latest_vaccine,nextDueDate:x.next_due_date}))
  });
}catch(e){console.error(e);res.status(500).json({error:'Não foi possível carregar os cartões de vacina.'})}});

app.post('/api/admin/vaccinations',needAuth,needCsrf,needDb,async(req,res)=>{const schema=z.object({
  tutorName:z.string().trim().min(2).max(140),tutorPhone:z.string().trim().min(8).max(40),tutorEmail:z.string().trim().email().max(200).optional().or(z.literal('')),
  petName:z.string().trim().min(1).max(120),species:z.string().trim().min(2).max(100),vaccineName:z.string().trim().min(2).max(160),
  batch:z.string().trim().max(120).optional().default(''),applicationDate:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  nextDueDate:z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().or(z.literal('')),notes:z.string().trim().max(1000).optional().default('')
});try{
  const p=schema.parse(req.body), client=await pool.connect();
  let petId,publicToken;
  try{
    await client.query('BEGIN');
    const existing=await client.query('SELECT id,public_token FROM cps_pets WHERE tutor_phone=$1 AND LOWER(pet_name)=LOWER($2) ORDER BY created_at DESC LIMIT 1',[p.tutorPhone,p.petName]);
    if(existing.rowCount){petId=existing.rows[0].id;publicToken=existing.rows[0].public_token;await client.query('UPDATE cps_pets SET tutor_name=$1,tutor_email=$2,species=$3,updated_at=NOW() WHERE id=$4',[p.tutorName,p.tutorEmail||null,p.species,petId])}
    else{petId=crypto.randomUUID();publicToken=crypto.randomUUID();await client.query('INSERT INTO cps_pets(id,tutor_name,tutor_phone,tutor_email,pet_name,species,public_token) VALUES($1,$2,$3,$4,$5,$6,$7)',[petId,p.tutorName,p.tutorPhone,p.tutorEmail||null,p.petName,p.species,publicToken])}
    const vaccinationId=crypto.randomUUID();
    await client.query('INSERT INTO cps_vaccinations(id,pet_id,vaccine_name,application_date,next_due_date,batch,veterinarian,notes) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',[vaccinationId,petId,p.vaccineName,p.applicationDate,p.nextDueDate||null,p.batch||null,'Isabela',p.notes||null]);
    await client.query('UPDATE cps_pets SET updated_at=NOW() WHERE id=$1',[petId]);
    await client.query('COMMIT');
    await audit(req,'create_vaccination','vaccination',vaccinationId,{petId,vaccine:p.vaccineName});
    res.status(201).json({ok:true,petId,vaccinationId,publicToken,cardUrl:'/cartao/'+publicToken});
  }catch(e){await client.query('ROLLBACK');throw e}finally{client.release()}
}catch(e){if(e instanceof z.ZodError)return res.status(400).json({error:'Confira os dados da vacinação.'});console.error(e);res.status(500).json({error:'Não foi possível registrar a vacinação.'})}});

app.get('/api/admin/finance',needAuth,needDb,async(req,res)=>{const [p,e]=await Promise.all([pool.query('SELECT p.id,p.booking_id,p.amount,p.method,p.paid_at,p.note,p.created_at,b.tutor_name,b.service FROM cps_payments p LEFT JOIN cps_bookings b ON b.id=p.booking_id ORDER BY p.paid_at DESC,p.created_at DESC LIMIT 500'),pool.query('SELECT id,amount,category,occurred_at,note,created_at FROM cps_expenses ORDER BY occurred_at DESC,created_at DESC LIMIT 500')]);res.json({payments:p.rows.map(x=>({...x,amount:Number(x.amount)})),expenses:e.rows.map(x=>({...x,amount:Number(x.amount)}))});});


app.use('/api',(req,res)=>res.status(404).json({error:'Rota da API não encontrada. Atualize a página e tente novamente.'}));
function icsEscape(v=''){return String(v).replace(/\\/g,'\\\\').replace(/\r?\n/g,'\\n').replace(/,/g,'\\,').replace(/;/g,'\\;')}
function isoDay(v){return v instanceof Date?v.toISOString().slice(0,10):String(v).slice(0,10)}
function icsDate(v){return isoDay(v).replace(/-/g,'')}
function icsNextDate(v){const x=new Date(isoDay(v)+'T12:00:00Z');x.setUTCDate(x.getUTCDate()+1);return x.toISOString().slice(0,10).replace(/-/g,'')}
function icsStamp(v=new Date()){const x=new Date(v);return x.toISOString().replace(/[-:]/g,'').replace(/\.\d{3}Z$/,'Z')}

app.get('/calendar/:token.ics',needDb,async(req,res)=>{try{
  const expected=process.env.CALENDAR_FEED_TOKEN||(process.env.SETUP_TOKEN?crypto.createHash('sha256').update(process.env.SETUP_TOKEN+':calendar').digest('hex').slice(0,32):'');
  if(!expected||req.params.token!==expected)return res.status(404).send('Not found');
  const q=await pool.query("SELECT * FROM cps_bookings WHERE status IN ('confirmed','completed') ORDER BY start_date,created_at");
  const lines=['BEGIN:VCALENDAR','VERSION:2.0','PRODID:-//Casal Pet Sitter//Agenda//PT-BR','CALSCALE:GREGORIAN','METHOD:PUBLISH','X-WR-CALNAME:Casal Pet Sitter','X-WR-TIMEZONE:America/Sao_Paulo'];
  for(const b of q.rows){
    const status=STATUS[b.status]||b.status,svc=SERVICE[b.service]||b.service;
    const details=[
      'Status: '+status,
      'Serviço: '+svc,
      'Tutor: '+b.tutor_name,
      'Telefone: '+b.phone,
      'Endereço: '+b.street+' — '+b.neighborhood+', Viçosa/MG',
      'Animais: '+b.animal_count+' ('+b.animals+')',
      ['pet_sitter','pet_sitter_passeio'].includes(b.service)?bookingVisitLabel({service:b.service,dateMode:b.date_mode,specificDates:b.specific_dates,specificSchedule:b.specific_schedule,visits:b.visits}):null,
      'Valor estimado: '+(b.estimated_total==null?'A confirmar':money(b.estimated_total)),
      b.notes?'Observações: '+b.notes:null
    ].filter(Boolean).join('\n');
    const eventDates=(b.date_mode==='specific'&&Array.isArray(b.specific_dates)&&b.specific_dates.length)?b.specific_dates:[null];
    for(let idx=0;idx<eventDates.length;idx++){const day=eventDates[idx];lines.push('BEGIN:VEVENT');
    lines.push('UID:'+b.id+(day?'-'+day:'')+'@casal-pet-sitter');
    lines.push('DTSTAMP:'+icsStamp(b.created_at));
    lines.push('LAST-MODIFIED:'+icsStamp(b.updated_at));
    lines.push('DTSTART;VALUE=DATE:'+icsDate(day||b.start_date));
    lines.push('DTEND;VALUE=DATE:'+icsNextDate(day||b.end_date));
    lines.push('SUMMARY:'+icsEscape('['+status+'] '+svc+' • '+b.tutor_name));
    lines.push('LOCATION:'+icsEscape(b.street+', '+b.neighborhood+', Viçosa - MG'));
    lines.push('DESCRIPTION:'+icsEscape(details));
    lines.push('END:VEVENT');}
  }
  lines.push('END:VCALENDAR');
  res.setHeader('Content-Type','text/calendar; charset=utf-8');
  res.setHeader('Content-Disposition','inline; filename="casal-pet-sitter.ics"');
  res.setHeader('Cache-Control','no-store, max-age=0');
  res.send(lines.join('\r\n'));
}catch(e){console.error(e);res.status(500).send('Calendar unavailable')}});


app.get('/cartao/:token',needDb,async(req,res)=>{try{
  const pet=await pool.query('SELECT * FROM cps_pets WHERE public_token=$1',[req.params.token]);
  if(!pet.rowCount)return res.status(404).send('Cartão não encontrado.');
  const p=pet.rows[0],vacc=await pool.query('SELECT vaccine_name,application_date,next_due_date,batch,veterinarian,notes FROM cps_vaccinations WHERE pet_id=$1 ORDER BY application_date DESC,created_at DESC',[p.id]);
  const escHtml=v=>String(v??'').replace(/[&<>"']/g,ch=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
  const dateBr=v=>{if(!v)return'—';const s=String(v).slice(0,10).split('-');return s.length===3?s.reverse().join('/'):String(v)};
  const rows=vacc.rows.map(v=>'<tr><td><strong>'+escHtml(v.vaccine_name)+'</strong></td><td>'+dateBr(v.application_date)+'</td><td>'+dateBr(v.next_due_date)+'</td><td>'+escHtml(v.batch||'—')+'</td></tr>').join('');
  res.send(`<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="theme-color" content="#B08A58"><title>Cartão de vacina • ${escHtml(p.pet_name)}</title><link rel="stylesheet" href="/styles.css"></head><body><main class="legal section-shell"><a class="back-link" href="/">← Casal Pet Sitter</a><div class="eyebrow">Cartão de vacina online</div><h1>${escHtml(p.pet_name)}</h1><p><strong>Tutor:</strong> ${escHtml(p.tutor_name)} &nbsp; • &nbsp; <strong>Espécie:</strong> ${escHtml(p.species)}</p><section class="panel-card"><h2>Histórico de vacinação</h2><div class="table-wrap"><table><thead><tr><th>Vacina</th><th>Aplicação</th><th>Próxima dose</th><th>Lote</th></tr></thead><tbody>${rows||'<tr><td colspan="4">Nenhuma vacina registrada.</td></tr>'}</tbody></table></div></section><section class="panel-card"><h2>Como funciona o lembrete?</h2><p class="muted">Mantemos a próxima dose registrada no sistema. Quando a data estiver se aproximando, o Casal Pet Sitter acompanha o vencimento e pode entrar em contato com o tutor para lembrar da vacinação.</p></section><p class="muted">Este cartão é um registro informativo dos atendimentos cadastrados pelo Casal Pet Sitter e não substitui documentos oficiais exigidos por autoridades ou estabelecimentos.</p></main></body></html>`);
}catch(e){console.error(e);res.status(500).send('Não foi possível abrir o cartão agora.')}});

app.get('/admin',(_req,res)=>res.sendFile(path.join(__dirname,'public','admin.html')));
app.get('/login',(_req,res)=>res.sendFile(path.join(__dirname,'public','login.html')));
app.get('/setup',(_req,res)=>res.sendFile(path.join(__dirname,'public','setup.html')));
app.get('/privacidade',(_req,res)=>res.sendFile(path.join(__dirname,'public','privacy.html')));
app.use((req,res,next)=>{if(req.path.startsWith('/api/'))return next();res.sendFile(path.join(__dirname,'public','index.html'))});
app.use((err,_req,res,_next)=>{console.error(err);res.status(err.status===400?400:500).json({error:err.status===400?'Confira os dados enviados.':'Não foi possível concluir agora. Tente novamente em alguns instantes.'})});

initDb().then(()=>app.listen(PORT,()=>console.log('Casal Pet Sitter online na porta '+PORT))).catch(err=>{console.error('Falha ao inicializar banco',err);app.listen(PORT,()=>console.log('Casal Pet Sitter em modo degradado na porta '+PORT))});
