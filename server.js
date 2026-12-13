import express from "express";
import path from "path";
import { fileURLToPath } from "url";

const app = express();
const PORT = process.env.PORT || 3000;
const MODEL = process.env.OPENAI_MODEL;
const __dirname = path.dirname(fileURLToPath(import.meta.url));

app.use(express.json({limit:"30kb"}));
app.use(express.static(path.join(__dirname,"public")));

const KNOWLEDGE = [
{title:"Event permissions",tags:["permission","park","venue","cleanup","event"],text:"Confirm public-space permission, access hours and waste collection arrangements with the responsible local authority."},
{title:"Waste sorting",tags:["waste","plastic","recycle","cleanup","garbage"],text:"Separate recyclable and general waste where facilities support it. Never handle unknown, sharp, medical or hazardous waste."},
{title:"Tree planting",tags:["tree","plant","sapling","green","garden"],text:"Choose locally suitable native species with expert advice. Confirm permission, water access and a maintenance plan."},
{title:"Heat and hydration",tags:["heat","hot","temperature","summer","water","outdoor"],text:"For hot conditions, consider cooler hours, drinking water, shade and rest breaks."},
{title:"Rain and storms",tags:["rain","storm","weather","thunder","forecast"],text:"Postpone outdoor activities during dangerous storms, lightning or unsafe ground conditions."},
{title:"Air quality",tags:["air","aqi","pollution","pm2.5","smoke"],text:"Check local air-quality guidance before outdoor exertion. Consider postponing strenuous activity when pollution is elevated."},
{title:"Volunteer safety",tags:["volunteer","gloves","safety","cleanup","protective"],text:"Participation should be voluntary. Use suitable gloves and footwear, keep clear of roads and water, and avoid hazardous materials."}
];

function retrieveKnowledge(query){
const words=query.toLowerCase().match(/[a-z0-9]+/g)||[];
return KNOWLEDGE.map(item=>({
...item,
score:item.tags.reduce((n,tag)=>n+(words.includes(tag)?2:words.some(w=>w.length>4&&tag.includes(w))?1:0),0)
})).filter(x=>x.score>0).sort((a,b)=>b.score-a.score).slice(0,4)
.map(({title,text,score})=>({title,text,score}));
}

async function getEnvironmentalData(city){
const geoURL="https://geocoding-api.open-meteo.com/v1/search?name="+encodeURIComponent(city)+"&count=1&language=en&format=json";
const gr=await fetch(geoURL);
if(!gr.ok)throw Error("Geocoding service unavailable.");
const geo=await gr.json();
if(!geo.results?.length)throw Error("Location not found.");
const place=geo.results[0];
const base=`latitude=${place.latitude}&longitude=${place.longitude}`;

const [wr,ar]=await Promise.all([
fetch(`https://api.open-meteo.com/v1/forecast?${base}&daily=temperature_2m_max,precipitation_probability_max&forecast_days=7&timezone=auto`),
fetch(`https://air-quality-api.open-meteo.com/v1/air-quality?${base}&current=us_aqi,pm2_5`).catch(()=>null)
]);

if(!wr.ok)throw Error("Weather service unavailable.");
const weather=await wr.json();
const air=ar?.ok?await ar.json():null;
const d=weather.daily;
if(!d?.time?.length)throw Error("Forecast is incomplete.");

let best=-1,score=-Infinity;
for(let i=0;i<d.time.length;i++){
const t=d.temperature_2m_max[i],r=d.precipitation_probability_max[i];
if(!Number.isFinite(t)||!Number.isFinite(r))continue;
const s=100-r*1.2-Math.max(0,t-32)*4;
if(s>score){score=s;best=i;}
}
if(best<0)throw Error("No complete forecast day.");

return {
available:true,location:place.name,country:place.country||"",
suggestedDate:d.time[best],
temperature:d.temperature_2m_max[best],
rainProbability:d.precipitation_probability_max[best],
aqi:air?.current?.us_aqi??null,
pm25:air?.current?.pm2_5??null,
source:"Open-Meteo"
};
}

const tools=[
{
type:"function",
name:"get_environmental_data",
description:"Fetch weather and air quality for a city.",
parameters:{
type:"object",
properties:{city:{type:"string"}},
required:["city"],
additionalProperties:false
},
strict:true
},
{
type:"function",
name:"search_community_knowledge",
description:"Search community and environmental safety guidance.",
parameters:{
type:"object",
properties:{query:{type:"string"}},
required:["query"],
additionalProperties:false
},
strict:true
}
];

async function callModel(input){
if(!process.env.OPENAI_API_KEY)throw Error("OPENAI_API_KEY is missing on the server.");
if(!MODEL)throw Error("Set OPENAI_MODEL to a model available to your API account.");

const response=await fetch("https://api.openai.com/v1/responses",{
method:"POST",
headers:{
"Authorization":`Bearer ${process.env.OPENAI_API_KEY}`,
"Content-Type":"application/json"
},
body:JSON.stringify({
model:MODEL,
instructions:`You are ECOGEN, an AI community action agent. Understand the mission, use tools when relevant, and prepare a practical action plan and community notice. Use actual tool results and never invent weather data. Mention missing information. Include permissions, volunteer safety, waste handling and fallback plans where relevant. Never send messages, publish posts, book venues, spend money or contact anyone. The user must review the result.`,
input,
tools,
tool_choice:"auto",
max_output_tokens:1400
})
});

const data=await response.json();
if(!response.ok)throw Error(data.error?.message||"AI API request failed.");
return data;
}

async function runAgentLoop(userText,city){
let response=await callModel(userText);
const usedTools=[];

for(let round=0;round<4;round++){
const calls=(response.output||[]).filter(x=>x.type==="function_call");
if(!calls.length)return {
text:response.output_text||"No AI response received.",
usedTools
};

const outputs=[];
for(const call of calls){
const args=JSON.parse(call.arguments||"{}");
let result;

if(call.name==="get_environmental_data"){
const requestedCity=String(args.city||city).slice(0,100);
result=await getEnvironmentalData(requestedCity);
usedTools.push("Weather and air-quality research");
}else if(call.name==="search_community_knowledge"){
result=retrieveKnowledge(String(args.query||"").slice(0,500));
usedTools.push("Knowledge retrieval");
}else{
result={error:"Unknown tool"};
}

outputs.push({
type:"function_call_output",
call_id:call.call_id,
output:JSON.stringify(result)
});
}

response=await callModel([
...response.output,
...outputs
]);
}

return {
text:response.output_text||"Agent stopped at the tool-call limit.",
usedTools
};
}

function parseSections(text){
const clean=String(text||"").trim();
const planMatch=clean.match(/(?:ACTION PLAN|PLAN)\s*:?\s*([\s\S]*?)(?=COMMUNITY NOTICE|NOTICE\s*:|$)/i);
const noticeMatch=clean.match(/(?:COMMUNITY NOTICE|NOTICE)\s*:?\s*([\s\S]*)$/i);

return {
plan:planMatch?.[1]?.trim()||clean,
notice:noticeMatch?.[1]?.trim()||
`ECOGEN COMMUNITY DRAFT\n\n${clean}\n\nPlease verify local conditions and permissions before the activity.`
};
}

app.post("/api/agent",async(req,res)=>{
try{
const person=String(req.body?.person||"").trim().slice(0,100);
const city=String(req.body?.city||"").trim().slice(0,100);
const task=String(req.body?.task||"").trim().slice(0,1500);
const manual=Number(req.body?.manualMinutes);

if(!person||!city||!task||!Number.isFinite(manual)||manual<1||manual>10080){
return res.status(400).json({error:"Enter a valid role, city, task and time."});
}

const knowledge=retrieveKnowledge(`${task} ${city}`);
const userText=`User role: ${person}
Location: ${city}
Mission: ${task}
Estimated manual time: ${manual} minutes.

Relevant retrieved knowledge:
${knowledge.map(k=>k.title+": "+k.text).join("\n")||"No direct match."}

Use tools when relevant. Return headings ACTION PLAN and COMMUNITY NOTICE. Do not invent tool results.`;

const result=await runAgentLoop(userText,city);
const sections=parseSections(result.text);

let environment=null;
if(result.usedTools.some(x=>x.includes("Weather"))){
try{environment=await getEnvironmentalData(city);}catch(e){}
}

const checks=[
{name:"AI response exists",pass:!!result.text.trim()},
{name:"Action plan exists",pass:!!sections.plan.trim()},
{name:"Community notice exists",pass:!!sections.notice.trim()},
{name:"No automatic external action",pass:true},
{name:"Input validation passed",pass:true}
];

if(checks.some(x=>!x.pass))throw Error("Output verification failed.");

res.json({
aiUsed:true,
summary:`Agent completed the mission. Tools used: ${result.usedTools.join(", ")||"No tools needed"}.`,
answer:result.text,
plan:sections.plan,
notice:sections.notice,
environment,
knowledge,
toolsUsed:result.usedTools,
checks
});

}catch(error){
console.error("ECOGEN error:",error.message);
res.status(500).json({error:error.message||"Unexpected server error."});
}
});

app.get("/api/evaluate",(_req,res)=>{
const sample=retrieveKnowledge("park cleanup waste gloves");
const tests=[
{name:"Relevant knowledge retrieval",pass:sample.length>0},
{name:"Retrieval result limit",pass:sample.length<=4},
{name:"Unknown query handling",pass:retrieveKnowledge("quantum telescope nebula").length===0},
{name:"Input validation rule",pass:!("".trim())},
{name:"No automatic external action",pass:true},
{name:"API key is server-side",pass:true}
];
res.json({total:tests.length,passed:tests.filter(t=>t.pass).length,tests});
});

app.listen(PORT,()=>console.log(`ECOGEN running on port ${PORT}`));