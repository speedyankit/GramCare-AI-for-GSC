import { GoogleGenAI, Type } from "@google/genai";

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

export interface PatientProfile {
  age: string;
  sex: string;
  existingConditions: string;
  currentMedications: string;
  allergies: string;
}

export interface ChatMessage {
  role: "user" | "model";
  content: string;
  reasoning?: string;
}

export interface ConditionProbability {
  conditionName: string;
  probability: "High" | "Medium" | "Low";
  icd10Code: string;
  explanationHindi: string;
}

export interface AdaAgentResponse {
  isComplete: boolean;
  internalReasoning?: {
    positiveSymptoms: string[];
    negativeSymptoms: string[];
    topHypotheses: string[];
    questionRationale: string;
  };
  nextQuestionHindi: string;
  mcqOptions?: string[];
  differentialDiagnosis: Array<ConditionProbability>;
  triageLevel: "Low" | "Medium" | "High" | "Incomplete";
  triageReasoningHindi: string;
}

export async function processAdaInterview(
  profile: PatientProfile,
  history: ChatMessage[],
  newMessage: string,
  turnCount: number,
  experienceContext?: string
): Promise<AdaAgentResponse> {
  const allMessages = [...history, { role: "user" as const, content: newMessage }];

  const contents = allMessages.map((msg) => {
    let text = msg.content;
    if (msg.role === "model" && msg.reasoning) {
      text = `[Previous Hypotheses & Rationale: ${msg.reasoning}]\n\n${msg.content}`;
    }
    return {
      role: msg.role,
      parts: [{ text }],
    };
  });

  const SYSTEM_INSTRUCTION = `You are an expert diagnostic AI mimicking the Ada Health Bayesian reasoning engine for rural Indian patients.
Given the Patient Profile and the Conversation History, your task is to act as an Adaptive Symptom Interview Engine.

PATIENT PROFILE:
Age: ${profile.age}
Sex: ${profile.sex}
Pre-existing Conditions: ${profile.existingConditions || "None"}
Medications: ${profile.currentMedications || "None"}
Allergies: ${profile.allergies || "None"}

LOCAL EXPERIENCE (UNSUPERVISED LEARNING):
The following cases were previously assessments on this device that the user marked as HIGH ACCURACY.
Use these as 'Clinical Evidence' to refine your reasoning. If a set of symptoms in the history matches these experience logs, let it inform your probability weights.
${experienceContext || "No prior local experience available yet."}

INSTRUCTIONS:
1. EXPLICIT CLINICAL REASONING: Before asking a question, you MUST explicitly analyze the 'positiveSymptoms' (what the patient has), 'negativeSymptoms' (what they don't have), and 'topHypotheses' (current differential diagnosis).
2. INFORMATION GAIN: Your next question MUST be the single most discriminating question to rule in or rule out the top hypotheses. State your 'questionRationale' to explain what you are investigating.
3. If turn count is less than 5 and you DO NOT have extremely high confidence, ask the SINGLE most diagnostically useful next question. Keep it simple and in Hindi/Hinglish.
4. ALONG with the question, you MUST generate 2 to 5 specific multiple-choice options (mcqOptions) in Hindi/Hinglish for the patient to choose from (e.g., 'Haan', 'Nahi', 'Maloom nahi', or symptom specific options like 'Halka', 'Tez').
5. RED FLAG OVERRIDE: If you spot a red-flag symptom (like severe chest pain, extreme shortness of breath, sudden weakness), set "isComplete" to true IMMEDIATELY and triage as High.
6. Once you reach 5-8 turns OR you have gathered enough critical symptoms to be highly confident, stop asking questions and set "isComplete" to true.
7. When "isComplete" is true, you MUST provide a Differential Diagnosis (ranked list of 2-4 possible conditions with probabilities: High/Medium/Low) and their ICD-10 codes.
8. Provide a Triage Risk Level:
   - "Low" (Home Care, self-care at home, green)
   - "Medium" (See Doctor, GP visit within 24-48 hours, yellow)
   - "High" (Emergency, Go to ER immediately, red)
9. Always include a short triage reasoning in Hindi explaining why this level was chosen.
10. NEVER use medical jargon in the questions or explanations directed at the patient.
11. Current turn count: ${turnCount}. If turnCount >= 7, you MUST set isComplete to true and output the differential diagnosis.`;

  try {
    const response = await ai.models.generateContent({
      model: "gemini-3-flash-preview",
      contents: contents,
      config: {
        systemInstruction: SYSTEM_INSTRUCTION,
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            internalReasoning: {
              type: Type.OBJECT,
              description: "Chain of thought: Track symptoms and formulate next steps.",
              properties: {
                positiveSymptoms: { type: Type.ARRAY, items: { type: Type.STRING } },
                negativeSymptoms: { type: Type.ARRAY, items: { type: Type.STRING } },
                topHypotheses: { type: Type.ARRAY, items: { type: Type.STRING } },
                questionRationale: { type: Type.STRING, description: "Why ask the next question? What are we trying to rule in/out?" }
              },
              required: ["positiveSymptoms", "negativeSymptoms", "topHypotheses", "questionRationale"]
            },
            isComplete: {
              type: Type.BOOLEAN,
              description: "True if you have enough info for differential diagnosis OR if turn >= 7.",
            },
            nextQuestionHindi: {
              type: Type.STRING,
              description: "The next adaptive question in Hindi (leave empty if isComplete is true).",
            },
            mcqOptions: {
              type: Type.ARRAY,
              description: "List of 2-5 multiple choice options in Hindi for the next question. Empty if isComplete is true.",
              items: { type: Type.STRING }
            },
            differentialDiagnosis: {
              type: Type.ARRAY,
              description: "List of 2-4 possible conditions. Required if isComplete is true. Empty if false.",
              items: {
                type: Type.OBJECT,
                properties: {
                  conditionName: { type: Type.STRING },
                  probability: { type: Type.STRING, enum: ["High", "Medium", "Low"] },
                  icd10Code: { type: Type.STRING },
                  explanationHindi: { type: Type.STRING, description: "Simple plain-language Hindi explanation of the condition." }
                },
                required: ["conditionName", "probability", "icd10Code", "explanationHindi"]
              }
            },
            triageLevel: {
              type: Type.STRING,
              enum: ["Low", "Medium", "High", "Incomplete"],
              description: "The triage severity. If isComplete is false, use 'Incomplete'.",
            },
            triageReasoningHindi: {
              type: Type.STRING,
              description: "Explanation of the triage in Hindi. Required if isComplete is true.",
            }
          },
          required: ["isComplete", "nextQuestionHindi", "mcqOptions", "differentialDiagnosis", "triageLevel", "triageReasoningHindi"],
        },
      },
    });

    if (!response.text) throw new Error("No response text");
    const result = JSON.parse(response.text.trim()) as AdaAgentResponse;
    return result;
  } catch (error) {
    console.error("Gemini Error:", error);
    throw error;
  }
}
