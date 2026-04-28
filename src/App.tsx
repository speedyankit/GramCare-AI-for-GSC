import { useState, useEffect, useRef } from "react";
import { Mic, Send, Stethoscope, AlertTriangle, CheckCircle2, Info, User, Activity, FileDown, Phone, MapPin, Users, Plus, ArrowLeft, FileText, Calendar, Video, LogOut } from "lucide-react";
import { useSpeechRecognition } from "./lib/useSpeechRecognition";
import { processAdaInterview, PatientProfile, AdaAgentResponse } from "./agents/ada_interview";
import { generatePDFReport } from "./lib/report_generator";
import { cn } from "./lib/utils";
import { motion, AnimatePresence } from "motion/react";
import { db, Family, Member, HealthRecord } from "./lib/db";

type AppState = "LOADING" | "ONBOARDING" | "DASHBOARD" | "ADD_MEMBER" | "MEMBER_DETAIL" | "INTERVIEW" | "REPORT";

export interface ChatMessage {
  role: "user" | "model";
  content: string;
  reasoning?: string;
}

export default function App() {
  const [appState, setAppState] = useState<AppState>("LOADING");
  
  // DB States
  const [family, setFamily] = useState<Family | null>(null);
  const [members, setMembers] = useState<Member[]>([]);
  const [selectedMember, setSelectedMember] = useState<Member | null>(null);
  const [memberRecords, setMemberRecords] = useState<HealthRecord[]>([]);
  const [isIndividual, setIsIndividual] = useState(false);

  // Onboarding & Add Member Forms
  const [familyName, setFamilyName] = useState("");
  const [profileForm, setProfileForm] = useState({
    name: "",
    age: "",
    sex: "Female",
    existingConditions: "",
    currentMedications: "",
    allergies: "",
    role: "dependent" as "head" | "adult" | "dependent"
  });

  // Interview States
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [inputText, setInputText] = useState("");
  const [isProcessing, setIsProcessing] = useState(false);
  const [triageResult, setTriageResult] = useState<AdaAgentResponse | null>(null);
  const [turnCount, setTurnCount] = useState(0);
  const [currentMcqOptions, setCurrentMcqOptions] = useState<string[]>([]);
  const [userLocation, setUserLocation] = useState<{lat: number, lng: number} | null>(null);
  const [locationDenied, setLocationDenied] = useState(false);
  const [lastRecordId, setLastRecordId] = useState<string | null>(null);
  const [feedbackGiven, setFeedbackGiven] = useState(false);
  
  const messagesEndRef = useRef<HTMLDivElement>(null);

  // Initialize DB & Load State
  useEffect(() => {
    const loadDb = async () => {
      try {
        const fam = await db.getFamily();
        if (fam) {
          setFamily(fam);
          if (fam.name === "Individual Account") {
            setIsIndividual(true);
          }
          const mems = await db.getMembers();
          setMembers(mems);
          if (fam.name === "Individual Account" && mems.length === 1) {
            handleSelectMember(mems[0]);
          }
          setAppState("DASHBOARD");
        } else {
          setAppState("ONBOARDING");
        }
      } catch (err) {
        console.error("DB Load Error:", err);
        setAppState("ONBOARDING");
      }
    };
    loadDb();
  }, []);

  const handleSpeechResult = (text: string) => {
    setInputText(text);
  };

  const { isListening, startListening, stopListening, error: speechError } = useSpeechRecognition(handleSpeechResult);

  const scrollToBottom = () => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  };

  useEffect(() => {
    if (appState === "INTERVIEW" || appState === "REPORT") {
      scrollToBottom();
    }

    if (appState === "REPORT" && triageResult && (triageResult.triageLevel === "High" || triageResult.triageLevel === "Medium")) {
      if ("geolocation" in navigator) {
        navigator.geolocation.getCurrentPosition(
          (position) => {
            setUserLocation({ lat: position.coords.latitude, lng: position.coords.longitude });
            setLocationDenied(false);
          },
          (error) => {
            console.error("Location error:", error);
            setLocationDenied(true);
          }
        );
      }
    }
  }, [messages, isProcessing, triageResult, appState, currentMcqOptions]);

  const handleCreateFamily = async () => {
    if (!familyName || !profileForm.name || !profileForm.age) {
      alert("Please fill required fields (Family Name, Your Name, Age).");
      return;
    }
    const { family: newFam, head } = await db.createFamily(familyName, profileForm);
    setFamily(newFam);
    setMembers([head]);
    setAppState("DASHBOARD");
  };

  const handleCreateIndividual = async () => {
    if (!profileForm.name || !profileForm.age) {
      alert("Please fill required fields (Name, Age).");
      return;
    }
    const { family: newFam, head } = await db.createFamily("Individual Account", { ...profileForm, role: 'head' });
    setFamily(newFam);
    setMembers([head]);
    setIsIndividual(true);
    handleSelectMember(head);
  };

  const handleAddMember = async () => {
    if (!profileForm.name || !profileForm.age) {
      alert("Please fill required fields.");
      return;
    }
    const newMember = await db.addMember(profileForm);
    setMembers((prev) => [...prev, newMember]);
    
    // If we were in individual mode, upgrade to family mode automatically
    if (isIndividual && family) {
      // Potentially update family name in DB too, but for now just clear local state
      setIsIndividual(false);
    }
    
    setAppState("DASHBOARD");
  };

  const handleSelectMember = async (member: Member) => {
    setSelectedMember(member);
    const records = await db.getRecords(member.id);
    setMemberRecords(records);
    setAppState("MEMBER_DETAIL");
  };

  const startInterviewForMember = () => {
    if (!selectedMember) return;
    setMessages([]);
    setTurnCount(0);
    setTriageResult(null);
    setCurrentMcqOptions([]);
    setAppState("INTERVIEW");
  };

  const sendMessage = async (text: string) => {
    if (!text.trim() || isProcessing || !selectedMember) return;

    const newMsg: ChatMessage = { role: "user", content: text };
    setMessages((prev) => [...prev, newMsg]);
    setInputText("");
    setCurrentMcqOptions([]); // Hide MCQs while sending
    setIsProcessing(true);

    try {
      const currentTurn = turnCount + 1;
      setTurnCount(currentTurn);

      // Convert Member to PatientProfile format
      const profile: PatientProfile = {
        age: selectedMember.age,
        sex: selectedMember.sex,
        existingConditions: selectedMember.existingConditions,
        currentMedications: selectedMember.currentMedications,
        allergies: selectedMember.allergies
      };

      // Fetch experience from local DB to improve model "expertise" on this device
      const experienceSummary = await db.getExperienceSummary();

      // Fetch from Gemini (Passing experience context for local learning)
      const data = await processAdaInterview(profile, messages, text, currentTurn, experienceSummary);

      if (data.isComplete) {
        setTriageResult(data);
        const record = await db.saveAssessmentRecord(selectedMember.id, data, [...messages, newMsg]);
        setLastRecordId(record.id); // Track last record for feedback
        setAppState("REPORT");
      } else {
        const reasoningText = data.internalReasoning 
          ? `Evaluating: ${data.internalReasoning.topHypotheses.slice(0, 2).join(", ")}. ${data.internalReasoning.questionRationale}`
          : undefined;

        setMessages((prev) => [
          ...prev,
          { role: "model", content: data.nextQuestionHindi, reasoning: reasoningText } // Need to cast this type or not import ChatMessage from ada_interview
        ]);
        setCurrentMcqOptions(data.mcqOptions || []);
      }
    } catch (error) {
      console.error(error);
      setMessages((prev) => [
        ...prev,
        { role: "model", content: "Kshama karein, network error hai. Kripya dobara koshish karein." }
      ]);
    } finally {
      setIsProcessing(false);
    }
  };

  const handleSend = () => {
    sendMessage(inputText);
  };

  const handleDownloadPDF = () => {
    if (triageResult && selectedMember) {
      generatePDFReport(selectedMember, messages, triageResult);
    }
  };

  const handleFeedback = async (type: 'accurate' | 'inaccurate' | 'helpful') => {
    if (lastRecordId) {
      await db.updateRecordFeedback(lastRecordId, type);
      setFeedbackGiven(true);
      // Brief toast or visual change
      setTimeout(() => setFeedbackGiven(false), 3000);
    }
  };

  const handleLogout = async () => {
    if (window.confirm("Are you sure you want to logout? This will clear all local health records on this device.")) {
      await db.clearAllData();
      window.location.reload();
    }
  };
  
  const resetProfileForm = () => setProfileForm({name: "", age: "", sex: "Female", existingConditions: "", currentMedications: "", allergies: "", role: "dependent"});

  if (appState === "LOADING") {
    return (
      <div className="min-h-screen bg-[#f1f5f9] font-sans flex items-center justify-center p-4">
         <div className="flex flex-col items-center gap-4">
            <Activity className="w-12 h-12 text-emerald-600 animate-pulse" />
            <p className="text-emerald-800 font-medium">Loading GramCare AI...</p>
         </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-[#f1f5f9] font-sans flex items-center justify-center p-4">
      <div className="w-full max-w-md bg-white rounded-[2rem] shadow-2xl overflow-hidden flex flex-col h-[90vh] max-h-[850px] border border-slate-200">
        
        {/* Header */}
        <header className="bg-emerald-700 text-white p-5 flex items-center justify-between shadow-sm flex-shrink-0 z-10 transition-colors duration-500">
          <div className="flex items-center gap-4">
            <div className="bg-white/10 p-2.5 rounded-2xl backdrop-blur-md">
              <Stethoscope className="w-6 h-6 text-emerald-100" />
            </div>
            <div>
              <h1 className="text-xl font-bold font-serif tracking-wide">GramCare AI</h1>
            </div>
          </div>
          <div className="flex items-center gap-3">
            {appState === "INTERVIEW" && (
              <div className="text-xs bg-emerald-800/50 px-3 py-1.5 rounded-full font-medium">
                Turn {turnCount}/7
              </div>
            )}
            {appState !== "ONBOARDING" && appState !== "LOADING" && (
              <button 
                onClick={handleLogout}
                className="p-2 hover:bg-white/10 rounded-xl transition-colors text-emerald-100"
                title="Logout"
              >
                <LogOut className="w-5 h-5" />
              </button>
            )}
          </div>
        </header>

        {/* --------- STATE 1: ONBOARDING (Create Family) --------- */}
        {appState === "ONBOARDING" && (
          <div className="flex-1 overflow-y-auto p-6 bg-slate-50 flex flex-col">
            <div className="text-center mb-6">
               <h2 className="text-2xl font-bold text-slate-800 mb-2">Welcome to GramCare</h2>
               <p className="text-sm text-slate-500">How would you like to use GramCare?</p>
            </div>

            <div className="flex gap-2 mb-6">
               <button 
                 onClick={() => setIsIndividual(true)}
                 className={cn(
                   "flex-1 py-3 px-2 rounded-2xl font-bold transition-all border-2",
                   isIndividual 
                     ? "bg-emerald-600 border-emerald-600 text-white shadow-lg shadow-emerald-200" 
                     : "bg-white border-slate-200 text-slate-500 hover:border-emerald-200"
                 )}
               >
                 Individual
               </button>
               <button 
                 onClick={() => setIsIndividual(false)}
                 className={cn(
                   "flex-1 py-3 px-2 rounded-2xl font-bold transition-all border-2",
                   !isIndividual 
                     ? "bg-emerald-600 border-emerald-600 text-white shadow-lg shadow-emerald-200" 
                     : "bg-white border-slate-200 text-slate-500 hover:border-emerald-200"
                 )}
               >
                 Family
               </button>
            </div>

            <div className="bg-white p-6 rounded-2xl shadow-sm border border-slate-100 mb-6 flex-1 space-y-6">
              
              {!isIndividual && (
                <motion.div initial={{ opacity: 0, scale: 0.95 }} animate={{ opacity: 1, scale: 1 }}>
                  <label className="text-xs font-bold text-slate-500 uppercase px-1">Family Group Name *</label>
                  <input 
                    type="text" 
                    value={familyName} 
                    onChange={(e) => setFamilyName(e.target.value)}
                    className="w-full mt-1 px-4 py-3 bg-emerald-50 border border-emerald-200 rounded-xl text-sm focus:ring-2 focus:ring-emerald-500/20 outline-none font-medium" 
                    placeholder="e.g. Singh Family"
                  />
                </motion.div>
              )}

              <div className={cn("pt-4", !isIndividual && "border-t border-slate-100")}>
                <h3 className="font-bold text-slate-800 mb-4">{isIndividual ? "Profile Details" : "Family Head Details (You)"}</h3>
                
                <div className="space-y-4">
                  <div>
                    <label className="text-xs font-bold text-slate-500 uppercase px-1">Full Name *</label>
                    <input 
                      type="text" 
                      value={profileForm.name} 
                      onChange={(e) => setProfileForm({...profileForm, name: e.target.value})}
                      className="w-full mt-1 px-4 py-3 bg-slate-50 border border-slate-200 rounded-xl text-sm outline-none" 
                      placeholder="e.g. Ramesh"
                    />
                  </div>

                  <div className="flex gap-4">
                    <div className="flex-1">
                      <label className="text-xs font-bold text-slate-500 uppercase px-1">Age *</label>
                      <input 
                        type="number" 
                        value={profileForm.age} 
                        onChange={(e) => setProfileForm({...profileForm, age: e.target.value})}
                        className="w-full mt-1 px-4 py-3 bg-slate-50 border border-slate-200 rounded-xl text-sm outline-none" 
                        placeholder="e.g. 45"
                      />
                    </div>
                    <div className="flex-1">
                      <label className="text-xs font-bold text-slate-500 uppercase px-1">Sex *</label>
                      <select 
                        value={profileForm.sex}
                        onChange={(e) => setProfileForm({...profileForm, sex: e.target.value})}
                        className="w-full mt-1 px-4 py-3 bg-slate-50 border border-slate-200 rounded-xl text-sm outline-none"
                      >
                        <option value="Female">Female</option>
                        <option value="Male">Male</option>
                        <option value="Other">Other</option>
                      </select>
                    </div>
                  </div>
                </div>
              </div>

            </div>
            <button 
              onClick={isIndividual ? handleCreateIndividual : handleCreateFamily}
              className="w-full bg-emerald-600 text-white font-semibold py-4 rounded-2xl shadow-lg shadow-emerald-600/20 hover:bg-emerald-700 transition-colors"
            >
              {isIndividual ? "Create Profile" : "Create Family Account"}
            </button>
          </div>
        )}

        {/* --------- STATE 2: FAMILY DASHBOARD --------- */}
        {appState === "DASHBOARD" && family && (
          <div className="flex-1 overflow-y-auto p-6 bg-slate-50 flex flex-col">
            <div className="flex items-center justify-between mb-8">
               <div>
                  <h2 className="text-xl font-bold text-slate-800">{isIndividual ? "My Health Profile" : family.name}</h2>
                  <p className="text-xs text-slate-500 font-mono tracking-widest mt-1">ID: {family.id}</p>
               </div>
               <div className="bg-emerald-100 p-3 rounded-2xl">
                  {isIndividual ? <User className="w-6 h-6 text-emerald-700" /> : <Users className="w-6 h-6 text-emerald-700" />}
               </div>
            </div>

            <div className="space-y-3 flex-1">
              <h3 className="text-sm font-bold tracking-wide text-slate-400 uppercase ml-1 mb-3">{isIndividual ? "Linked Profile" : "Family Members"}</h3>
              {members.map((mem) => (
                <button
                  key={mem.id}
                  onClick={() => handleSelectMember(mem)}
                  className="w-full bg-white p-4 rounded-2xl border border-slate-200 shadow-sm hover:border-emerald-300 hover:shadow-emerald-100 transition-all text-left flex items-center justify-between group"
                >
                  <div className="flex items-center gap-3">
                    <div className="w-12 h-12 rounded-full bg-emerald-50 flex items-center justify-center shrink-0 border border-emerald-100">
                       <User className="w-6 h-6 text-emerald-600" />
                    </div>
                    <div>
                      <div className="flex items-center gap-2">
                         <h4 className="font-bold text-slate-800 group-hover:text-emerald-700">{mem.name}</h4>
                         {mem.role === 'head' && !isIndividual && <span className="bg-amber-100 text-amber-800 text-[10px] font-bold px-2 py-0.5 rounded-full uppercase">Head</span>}
                      </div>
                      <p className="text-xs text-slate-500 mt-0.5">{mem.age} yrs • {mem.sex}</p>
                    </div>
                  </div>
                  <div className="text-[10px] font-mono text-slate-300 px-2 group-hover:text-emerald-400 transition-colors">
                     {mem.id}
                  </div>
                </button>
              ))}
              
              <button
                onClick={() => { resetProfileForm(); setAppState("ADD_MEMBER"); }}
                className="w-full mt-4 bg-slate-100 border border-dashed border-slate-300 p-4 rounded-2xl text-slate-600 font-semibold flex items-center justify-center gap-2 hover:bg-slate-200 hover:text-slate-800 transition"
              >
                <Plus className="w-5 h-5" /> {isIndividual ? "Add Family Member" : "Add New Member"}
              </button>
            </div>
            
            <p className="text-[10px] text-center text-slate-400 leading-tight mt-6">
              All records are securely encrypted and stored locally on your device for offline use.
            </p>
          </div>
        )}

        {/* --------- STATE 3: ADD MEMBER --------- */}
        {appState === "ADD_MEMBER" && (
           <div className="flex-1 overflow-y-auto p-6 bg-slate-50 flex flex-col">
              <button onClick={() => setAppState("DASHBOARD")} className="flex items-center gap-2 text-slate-500 hover:text-slate-800 mb-6 w-fit font-medium text-sm">
                 <ArrowLeft className="w-4 h-4" /> Back to Dashboard
              </button>
              
              <div className="bg-white p-6 rounded-2xl shadow-sm border border-slate-100 mb-6 flex-1 space-y-4">
                 <h2 className="text-lg font-bold text-slate-800 mb-4">Add Family Member</h2>
                 
                 <div>
                    <label className="text-xs font-bold text-slate-500 uppercase px-1">Name *</label>
                    <input type="text" value={profileForm.name} onChange={(e) => setProfileForm({...profileForm, name: e.target.value})} className="w-full mt-1 px-4 py-3 bg-slate-50 border border-slate-200 rounded-xl text-sm outline-none" />
                 </div>
                 <div className="flex gap-4">
                    <div className="flex-1">
                      <label className="text-xs font-bold text-slate-500 uppercase px-1">Age *</label>
                      <input type="number" value={profileForm.age} onChange={(e) => setProfileForm({...profileForm, age: e.target.value})} className="w-full mt-1 px-4 py-3 bg-slate-50 border border-slate-200 rounded-xl text-sm outline-none" />
                    </div>
                    <div className="flex-1">
                      <label className="text-xs font-bold text-slate-500 uppercase px-1">Sex *</label>
                      <select value={profileForm.sex} onChange={(e) => setProfileForm({...profileForm, sex: e.target.value})} className="w-full mt-1 px-4 py-3 bg-slate-50 border border-slate-200 rounded-xl text-sm outline-none">
                        <option value="Female">Female</option>
                        <option value="Male">Male</option>
                        <option value="Other">Other</option>
                      </select>
                    </div>
                  </div>
                 
                  <div>
                    <label className="text-xs font-bold text-slate-500 uppercase px-1">Role Type</label>
                    <select value={profileForm.role} onChange={(e) => setProfileForm({...profileForm, role: e.target.value as 'adult' | 'dependent'})} className="w-full mt-1 px-4 py-3 bg-slate-50 border border-slate-200 rounded-xl text-sm outline-none">
                      <option value="adult">Adult (Self-managed)</option>
                      <option value="dependent">Dependent (Child/Elderly)</option>
                    </select>
                  </div>
              </div>
              <button onClick={handleAddMember} className="w-full bg-emerald-600 text-white font-semibold py-4 rounded-2xl shadow-lg hover:bg-emerald-700 transition">Save Member</button>
           </div>
        )}

        {/* --------- STATE 4: MEMBER DETAIL (Records Hub) --------- */}
        {appState === "MEMBER_DETAIL" && selectedMember && (
           <div className="flex-1 overflow-y-auto p-6 bg-slate-50 flex flex-col">
              {!isIndividual ? (
                <button onClick={() => setAppState("DASHBOARD")} className="flex items-center gap-2 text-slate-500 hover:text-slate-800 mb-6 w-fit font-medium text-sm">
                   <ArrowLeft className="w-4 h-4" /> Back to Home
                </button>
              ) : (
                <div className="flex items-center justify-between mb-6">
                   <div className="text-xs font-bold text-slate-400 uppercase tracking-widest">My Medical Records</div>
                   <button onClick={() => { setIsIndividual(false); setAppState("DASHBOARD"); }} className="text-xs font-bold text-emerald-600 hover:text-emerald-800 underline">Add Family Members</button>
                </div>
              )}
              
              <div className="bg-white p-6 rounded-2xl shadow-sm border border-slate-200 mb-6 text-center shadow-emerald-900/5">
                 <div className="w-20 h-20 rounded-full bg-emerald-50 border-4 border-white shadow-sm flex items-center justify-center mx-auto mb-3">
                    <User className="w-10 h-10 text-emerald-600" />
                 </div>
                 <h2 className="text-2xl font-bold text-slate-800">{selectedMember.name}</h2>
                 <p className="text-sm text-slate-500 mt-1">{selectedMember.age} yrs • {selectedMember.sex} • {selectedMember.role}</p>
                 <div className="mt-3 inline-block bg-slate-100 text-slate-500 text-xs font-mono px-3 py-1 rounded-full uppercase tracking-widest">{selectedMember.id}</div>
              </div>

              <button onClick={startInterviewForMember} className="w-full bg-emerald-700 text-white font-bold py-4 rounded-2xl shadow-lg shadow-emerald-700/20 hover:bg-emerald-800 hover:-translate-y-0.5 transition flex items-center justify-center gap-2 mb-8">
                 <Stethoscope className="w-5 h-5" /> Start New Symptom Check
              </button>

              <div className="flex items-center gap-2 mb-4 ml-1">
                 <Activity className="w-4 h-4 text-slate-400" />
                 <h3 className="text-sm font-bold tracking-widest text-slate-400 uppercase">Health Records</h3>
              </div>
              
              <div className="space-y-3 flex-1 pb-4">
                 {memberRecords.length === 0 ? (
                    <div className="text-center py-10 border-2 border-dashed border-slate-200 rounded-3xl bg-white/50">
                       <FileText className="w-10 h-10 text-slate-300 mx-auto mb-3" />
                       <p className="text-sm text-slate-500 font-medium">No past records found.</p>
                       <p className="text-xs text-slate-400 mt-1">Completed triage reports will appear here.</p>
                    </div>
                 ) : (
                    memberRecords.map(record => (
                       <div key={record.id} className="bg-white p-4 rounded-2xl border border-slate-200 shadow-sm flex items-start gap-4 hover:border-emerald-200 transition-colors cursor-pointer group">
                          <div className="p-3 bg-slate-50 rounded-xl shrink-0 group-hover:bg-emerald-50 transition-colors">
                             <Calendar className="w-5 h-5 text-slate-400 group-hover:text-emerald-600" />
                          </div>
                          <div className="flex-1 pr-2">
                             <h4 className="font-bold text-slate-800 tracking-tight">{record.type === 'assessment' ? "Symptom Assessment" : "Report"}</h4>
                             <p className="text-[11px] font-semibold text-slate-400 mt-0.5 uppercase tracking-wider">{new Date(record.date).toLocaleDateString()} at {new Date(record.date).toLocaleTimeString([], {hour: '2-digit', minute:'2-digit'})}</p>
                             
                             {record.type === 'assessment' && record.data.triageResult && (
                                <div className="mt-3 flex items-center gap-2">
                                   <span className={cn(
                                       "text-[10px] font-bold px-2 py-0.5 rounded-md uppercase tracking-wide",
                                       record.data.triageResult.triageLevel === "High" ? "bg-red-100 text-red-700" :
                                       record.data.triageResult.triageLevel === "Medium" ? "bg-amber-100 text-amber-700" :
                                       "bg-emerald-100 text-emerald-700"
                                   )}>
                                      Risk: {record.data.triageResult.triageLevel}
                                   </span>
                                </div>
                             )}
                          </div>
                       </div>
                    ))
                 )}
              </div>
           </div>
        )}

        {/* --------- STATE 5: Interactive Interview --------- */}
        {appState === "INTERVIEW" && selectedMember && (
          <div className="flex flex-col flex-1 h-full overflow-hidden">
            <div className="p-3 bg-emerald-800 border-b border-emerald-900 flex items-center gap-2 text-emerald-50 font-medium text-xs tracking-wide">
               <User className="w-4 h-4 opacity-70" /> 
               Assessment for <span className="font-bold">{selectedMember.name}</span>
               <button onClick={() => setAppState("MEMBER_DETAIL")} className="ml-auto underline opacity-80 hover:opacity-100">Cancel/Exit</button>
            </div>
            
            <div className="flex-1 overflow-y-auto p-5 pb-8 space-y-6 bg-slate-50 relative">
              <AnimatePresence>
                {messages.length === 0 && (
                  <motion.div 
                    key="welcome-message"
                    initial={{ opacity: 0, y: 10 }}
                    animate={{ opacity: 1, y: 0 }}
                    className="text-center p-8 bg-white rounded-3xl border border-slate-100 shadow-sm mt-4"
                  >
                    <Activity className="w-12 h-12 text-emerald-400 mx-auto mb-4" />
                    <h2 className="text-base font-bold text-slate-800 mb-2">Namaste.</h2>
                    <p className="text-sm text-slate-500 mb-6">What symptoms is {selectedMember.name} experiencing today? You can speak in Hindi or English.</p>
                  </motion.div>
                )}

                {messages.map((msg, idx) => (
                  <motion.div 
                    key={`msg-${idx}-${msg.role}`}
                    initial={{ opacity: 0, scale: 0.95, y: 10 }}
                    animate={{ opacity: 1, scale: 1, y: 0 }}
                    className={cn(
                      "flex w-full",
                      msg.role === "user" ? "justify-end" : "justify-start"
                    )}
                  >
                    <div 
                      className={cn(
                        "w-full flex flex-col",
                        msg.role === "user" ? "items-end" : "items-start"
                      )}
                    >
                      {msg.reasoning && (
                        <div className="flex items-center gap-1 mb-1.5 ml-1 text-emerald-600">
                           <Activity className="w-3.5 h-3.5" />
                           <span className="text-[10px] font-bold uppercase tracking-wider bg-emerald-50 px-2 py-0.5 rounded-full border border-emerald-100 shadow-sm">{msg.reasoning}</span>
                        </div>
                      )}
                      <div 
                        className={cn(
                          "max-w-[85%] rounded-2xl px-5 py-3.5 shadow-sm text-[15px] leading-relaxed",
                          msg.role === "user" 
                            ? "bg-slate-800 text-white rounded-br-sm" 
                            : "bg-white text-slate-800 border border-slate-100 rounded-bl-sm"
                        )}
                      >
                        {msg.content}
                      </div>
                    </div>
                  </motion.div>
                ))}

                {isProcessing && (
                  <motion.div key="processing-indicator" initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="flex justify-start w-full">
                    <div className="max-w-[85%] rounded-2xl px-5 py-4 shadow-sm bg-white border border-slate-100 rounded-bl-sm flex gap-2 items-center">
                      <div className="w-2 h-2 rounded-full bg-emerald-300 animate-bounce" style={{ animationDelay: '0ms' }} />
                      <div className="w-2 h-2 rounded-full bg-emerald-400 animate-bounce" style={{ animationDelay: '150ms' }} />
                      <div className="w-2 h-2 rounded-full bg-emerald-500 animate-bounce" style={{ animationDelay: '300ms' }} />
                    </div>
                  </motion.div>
                )}

                {!isProcessing && currentMcqOptions.length > 0 && (
                  <motion.div key="mcq-options" initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} className="flex flex-col gap-2 w-full mt-2">
                    {currentMcqOptions.map((opt, i) => (
                      <button
                        key={`mcq-${i}`}
                        onClick={() => sendMessage(opt)}
                        className="w-[85%] bg-white border border-emerald-200 text-emerald-800 font-medium py-3 px-4 rounded-xl shadow-sm hover:bg-emerald-50 transition-colors text-left self-start"
                      >
                        {opt}
                      </button>
                    ))}
                  </motion.div>
                )}
                
                <div key="messages-end" ref={messagesEndRef} className="h-2" />
              </AnimatePresence>
            </div>

            {/* Input Area */}
            <div className="p-4 bg-white border-t border-slate-100 flex-shrink-0 z-10">
              {speechError && <div className="mb-2 text-xs text-red-500 text-center font-medium bg-red-50 py-1 rounded-full">{speechError}</div>}
              
              <div className="flex items-center gap-3 relative">
                <div className="relative flex-1">
                  <input
                    disabled={isProcessing || isListening}
                    type="text"
                    placeholder="Type symptom..."
                    value={inputText}
                    onChange={(e) => setInputText(e.target.value)}
                    onKeyDown={(e) => e.key === "Enter" && handleSend()}
                    className="w-full pl-5 pr-12 py-3.5 bg-slate-50 border border-slate-200 rounded-2xl text-[15px] outline-none focus:ring-2 focus:ring-emerald-500/20"
                  />
                  <button
                    onClick={isListening ? stopListening : startListening}
                    disabled={isProcessing}
                    className={cn(
                      "absolute right-2 top-1/2 -translate-y-1/2 p-2 rounded-xl transition-all outline-none",
                      isListening ? "bg-red-100 text-red-600 animate-pulse" : "text-slate-400 hover:bg-slate-200",
                      isProcessing && "opacity-50"
                    )}
                  >
                    <Mic className="w-5 h-5" />
                  </button>
                </div>
                <button
                  onClick={handleSend}
                  disabled={!inputText.trim() || isProcessing}
                  className="bg-emerald-600 text-white p-3.5 rounded-2xl shadow-sm hover:bg-emerald-700 disabled:opacity-50 transition-all outline-none"
                >
                  <Send className="w-5 h-5" />
                </button>
              </div>
            </div>
          </div>
        )}

        {/* --------- STATE 6: Report & Differential Diagnosis --------- */}
        {appState === "REPORT" && triageResult && (
          <div className="flex flex-col flex-1 h-full overflow-hidden">
             <div className="flex-1 overflow-y-auto p-5 bg-slate-50 space-y-6">
                
                {/* Patient Summary Card */}
                <div className="bg-white rounded-3xl p-6 shadow-sm border border-slate-100">
                  <div className="flex justify-between items-start mb-4">
                    <div className="flex items-center gap-4">
                       <div className="w-12 h-12 bg-emerald-50 text-emerald-600 rounded-full flex items-center justify-center border border-emerald-100">
                          <User className="w-6 h-6" />
                       </div>
                       <div>
                         <h2 className="font-bold text-xl text-slate-800">{selectedMember?.name}</h2>
                         <p className="text-sm font-medium text-slate-500 mt-0.5">{selectedMember?.age} yrs • {selectedMember?.sex}</p>
                       </div>
                    </div>
                    <div className="text-[10px] font-mono text-slate-400 bg-slate-50 px-2.5 py-1 rounded-md border border-slate-100">{selectedMember?.id}</div>
                  </div>
                  
                  {(selectedMember?.existingConditions || selectedMember?.allergies) && (
                     <div className="grid grid-cols-2 gap-4 pt-4 border-t border-slate-100">
                        {selectedMember?.existingConditions && (
                          <div>
                            <p className="text-xs font-bold text-slate-400 uppercase tracking-wider mb-1">Conditions</p>
                            <p className="text-sm text-slate-700 font-medium">{selectedMember.existingConditions}</p>
                          </div>
                        )}
                        {selectedMember?.allergies && (
                          <div>
                            <p className="text-xs font-bold text-slate-400 uppercase tracking-wider mb-1">Allergies</p>
                            <p className="text-sm text-slate-700 font-medium">{selectedMember.allergies}</p>
                          </div>
                        )}
                     </div>
                  )}
                </div>

                {/* Triage Alert Banner */}
                <div className={cn(
                      "rounded-3xl p-6 shadow-sm border",
                      triageResult.triageLevel === "High" ? "bg-red-50 border-red-200" :
                      triageResult.triageLevel === "Medium" ? "bg-amber-50 border-amber-200" :
                      "bg-emerald-50 border-emerald-200"
                    )}>
                  <div className="flex items-center gap-3 mb-4 border-b border-white/40 pb-4">
                    <div className={cn(
                      "p-3 rounded-2xl",
                      triageResult.triageLevel === "High" ? "bg-red-100 text-red-600" :
                      triageResult.triageLevel === "Medium" ? "bg-amber-100 text-amber-600" :
                      "bg-emerald-100 text-emerald-600"
                    )}>
                      {triageResult.triageLevel === "High" && <AlertTriangle className="w-6 h-6" />}
                      {triageResult.triageLevel === "Medium" && <Info className="w-6 h-6" />}
                      {triageResult.triageLevel === "Low" && <CheckCircle2 className="w-6 h-6" />}
                    </div>
                    <div>
                      <p className={cn(
                        "text-xs font-bold uppercase tracking-widest",
                        triageResult.triageLevel === "High" ? "text-red-500" :
                        triageResult.triageLevel === "Medium" ? "text-amber-600" :
                        "text-emerald-600"
                      )}>Risk Assessment</p>
                      <h3 className={cn(
                        "font-bold text-2xl tracking-tight mt-0.5",
                        triageResult.triageLevel === "High" ? "text-red-800" :
                        triageResult.triageLevel === "Medium" ? "text-amber-800" :
                        "text-emerald-800"
                      )}>Level: {triageResult.triageLevel}</h3>
                    </div>
                  </div>
                  <p className={cn(
                    "text-[15px] font-medium leading-relaxed rounded-2xl",
                    triageResult.triageLevel === "High" ? "text-red-900" :
                    triageResult.triageLevel === "Medium" ? "text-amber-900" :
                    "text-emerald-900"
                  )}>
                    {triageResult.triageReasoningHindi}
                  </p>

                  {/* Actions based on risk */}
                  {triageResult.triageLevel === "High" && (
                     <div className="flex flex-col gap-3 mt-6">
                         <a href="tel:108" className="bg-red-600 text-white rounded-xl py-4 px-4 font-bold text-center flex items-center justify-center gap-2 shadow-lg shadow-red-600/20 hover:bg-red-700 transition">
                            <Phone className="w-5 h-5" /> Call Ambulance (108)
                         </a>
                         
                         <div className="bg-white rounded-xl overflow-hidden border border-red-200 mt-2 shadow-sm">
                           <div className="p-3 bg-red-50 flex items-center gap-2 border-b border-red-100">
                              <MapPin className="w-4 h-4 text-red-600" />
                              <h4 className="text-sm font-bold text-red-800">Nearest Hospitals</h4>
                           </div>
                           <iframe 
                             width="100%" 
                             height="250" 
                             style={{ border: 0 }} 
                             loading="lazy" 
                             allowFullScreen 
                             referrerPolicy="no-referrer-when-downgrade" 
                             src={`https://maps.google.com/maps?q=nearest+hospital${userLocation ? `+near+${userLocation.lat},${userLocation.lng}` : ''}&t=&z=13&ie=UTF8&iwloc=&output=embed`}
                           ></iframe>
                           <a href={`https://www.google.com/maps/search/nearest+hospital${userLocation ? `/@${userLocation.lat},${userLocation.lng},14z` : ''}`} target="_blank" rel="noreferrer" className="block w-full text-center py-3 bg-slate-50 text-red-700 font-semibold text-sm hover:bg-slate-100 transition">
                              Open in Google Maps
                           </a>
                         </div>
                     </div>
                  )}

                  {triageResult.triageLevel === "Medium" && (
                     <div className="flex flex-col gap-3 mt-6">
                         <button 
                           onClick={() => window.open('https://meet.google.com/new', '_blank')}
                           className="bg-amber-600 text-white rounded-xl py-4 px-4 font-bold text-center flex items-center justify-center gap-2 shadow-lg shadow-amber-600/20 hover:bg-amber-700 transition"
                         >
                            <Video className="w-5 h-5" /> Consult Doctor Online Now
                         </button>

                         <div className="bg-white rounded-xl overflow-hidden border border-amber-200 shadow-sm mt-2">
                           <div className="p-3 bg-amber-50 flex items-center gap-2 border-b border-amber-100">
                              <MapPin className="w-4 h-4 text-amber-600" />
                              <h4 className="text-sm font-bold text-amber-800">Nearest Clinics & Doctors</h4>
                           </div>
                           <iframe 
                             width="100%" 
                             height="250" 
                             style={{ border: 0 }} 
                             loading="lazy" 
                             allowFullScreen 
                             referrerPolicy="no-referrer-when-downgrade" 
                             src={`https://maps.google.com/maps?q=nearest+doctor+clinic${userLocation ? `+near+${userLocation.lat},${userLocation.lng}` : ''}&t=&z=14&ie=UTF8&iwloc=&output=embed`}
                           ></iframe>
                           <a href={`https://www.google.com/maps/search/nearest+doctor+clinic${userLocation ? `/@${userLocation.lat},${userLocation.lng},14z` : ''}`} target="_blank" rel="noreferrer" className="block w-full text-center py-3 bg-slate-50 text-amber-700 font-semibold text-sm hover:bg-slate-100 transition">
                              Open in Google Maps
                           </a>
                         </div>
                     </div>
                  )}
                </div>

                {/* Local Learning & Feedback */}
                <div className="bg-indigo-50 rounded-3xl p-6 shadow-sm border border-indigo-100">
                  <div className="flex items-center gap-2 mb-3">
                     <Activity className="w-5 h-5 text-indigo-600" />
                     <h4 className="text-xs font-bold text-indigo-800 uppercase tracking-widest">Self-Improvement Protocol</h4>
                  </div>
                  <p className="text-xs text-indigo-900/70 mb-4 leading-relaxed font-serif italic">
                    Help GramCare AI learn from this experience. Your feedback accurately trains the local triage engine for your personal health signature.
                  </p>
                  
                  {feedbackGiven ? (
                    <motion.div initial={{ opacity: 0, y: 5 }} animate={{ opacity: 1, y: 0 }} className="bg-white rounded-xl p-3 text-center border border-indigo-200">
                       <p className="text-sm font-bold text-indigo-700">Experience Recorded! AI has updated its local clinical model.</p>
                    </motion.div>
                  ) : (
                    <div className="flex gap-2">
                       <button 
                         onClick={() => handleFeedback('accurate')} 
                         className="flex-1 bg-white border border-indigo-200 text-indigo-700 py-2.5 rounded-xl text-xs font-bold hover:bg-indigo-600 hover:text-white transition shadow-sm"
                       >
                         Highly Accurate
                       </button>
                       <button 
                         onClick={() => handleFeedback('inaccurate')} 
                         className="flex-1 bg-white border border-indigo-200 text-indigo-400 py-2.5 rounded-xl text-xs font-bold hover:bg-red-50 hover:text-red-600 transition shadow-sm"
                       >
                         Needs Improvement
                       </button>
                    </div>
                  )}
                </div>

                {/* Differential Diagnosis List */}
                <div className="bg-white rounded-3xl p-6 shadow-sm border border-slate-100">
                  <div className="flex items-center gap-2 mb-6 pb-4 border-b border-slate-100">
                     <Activity className="w-5 h-5 text-indigo-600" />
                     <h4 className="text-sm font-bold text-slate-800 uppercase tracking-widest">Differential Diagnosis</h4>
                  </div>
                  
                  <div className="space-y-6">
                    {triageResult.differentialDiagnosis?.map((condition, idx) => (
                      <div key={condition.icd10Code || `diff-${idx}`} className="relative pl-5 before:absolute before:left-0 before:top-2 before:bottom-0 before:w-1.5 before:bg-slate-100 before:rounded-full">
                        <div className="flex justify-between items-start mb-2">
                          <div>
                            <h5 className="font-bold text-slate-800 text-lg tabular-nums flex items-center flex-wrap gap-2">
                              {condition.conditionName} 
                              <span className="text-[10px] font-mono text-slate-500 font-bold border border-slate-200 bg-slate-50 rounded px-1.5 py-0.5 leading-none">{condition.icd10Code}</span>
                            </h5>
                          </div>
                          <span className={cn(
                            "text-[10px] uppercase tracking-widest font-bold px-3 py-1 rounded-full shadow-sm whitespace-nowrap",
                            condition.probability === "High" ? "bg-red-100 text-red-700 border border-red-200" :
                            condition.probability === "Medium" ? "bg-amber-100 text-amber-700 border border-amber-200" :
                            "bg-slate-100 text-slate-500 border border-slate-200"
                          )}>
                            {condition.probability}
                          </span>
                        </div>
                        <p className="text-[14px] text-slate-600 leading-relaxed font-medium bg-slate-50 p-4 rounded-2xl border border-slate-100 mt-3">{condition.explanationHindi}</p>
                      </div>
                    ))}
                  </div>
                </div>

                {/* Actions */}
                <div className="flex flex-col gap-3 pb-6 border-t border-slate-200 pt-6">
                  <button 
                    onClick={handleDownloadPDF}
                    className="w-full bg-slate-800 text-white font-semibold py-4 rounded-2xl shadow-lg flex items-center justify-center gap-2 hover:bg-slate-900 transition-colors"
                  >
                    <FileDown className="w-5 h-5" />
                    Download Assessment PDF
                  </button>
                  <button 
                    onClick={() => { handleSelectMember(selectedMember!); }} 
                    className="w-full bg-white border-2 border-slate-200 text-slate-700 font-bold py-3.5 rounded-2xl flex items-center justify-center gap-2 hover:bg-slate-50 hover:border-slate-300 transition-colors"
                  >
                    <ArrowLeft className="w-5 h-5" />
                    Back to Member Records
                  </button>
                  
                  <p className="text-[10px] text-center text-slate-400 leading-tight px-4 mt-2">
                    This is a preliminary assessment powered by AI. It is strictly not a medical diagnosis. Share this report with a qualified healthcare professional.
                  </p>
                </div>

             </div>
          </div>
        )}

      </div>
    </div>
  );
}
