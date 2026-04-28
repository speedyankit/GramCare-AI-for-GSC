import localforage from 'localforage';
import { AdaAgentResponse, ChatMessage } from '../agents/ada_interview';

localforage.config({
  name: 'GramCareDB',
  storeName: 'family_health_records'
});

export interface Family {
  id: string;
  name: string;
  createdAt: number;
}

export interface Member {
  id: string;
  familyId: string;
  role: 'head' | 'adult' | 'dependent';
  name: string;
  age: string;
  sex: string;
  existingConditions: string;
  currentMedications: string;
  allergies: string;
}

export interface HealthRecord {
  id: string;
  memberId: string;
  type: 'assessment' | 'lab_report' | 'consultation';
  date: number;
  data: {
    triageResult: AdaAgentResponse;
    interviewLog: ChatMessage[];
    feedback?: 'accurate' | 'inaccurate' | 'helpful';
    userNotes?: string;
  };
}

// Generate short IDs
const generateShortId = () => Math.random().toString(36).substring(2, 6).toUpperCase();

export const db = {
  async getFamily(): Promise<Family | null> {
    return await localforage.getItem<Family>('current_family');
  },

  async updateRecordFeedback(recordId: string, feedback: 'accurate' | 'inaccurate' | 'helpful'): Promise<void> {
    const allRecords = await localforage.getItem<HealthRecord[]>('all_records') || [];
    const index = allRecords.findIndex(r => r.id === recordId);
    if (index !== -1) {
      allRecords[index].data.feedback = feedback;
      await localforage.setItem('all_records', allRecords);
    }
  },

  async getExperienceSummary(): Promise<string> {
    const allRecords = await localforage.getItem<HealthRecord[]>('all_records') || [];
    const successfulCases = allRecords
      .filter(r => r.data.feedback === 'accurate' || r.data.feedback === 'helpful')
      .slice(-10); // Last 10 successful cases to avoid prompt bloat

    if (successfulCases.length === 0) return "No prior local experience yet.";

    return successfulCases.map(r => {
      const topCondition = r.data.triageResult.differentialDiagnosis?.[0]?.conditionName || "Unknown";
      const symptoms = r.data.interviewLog.filter(m => m.role === 'user').map(m => m.content).join(", ");
      return `- Symptoms: [${symptoms}] -> Result: ${topCondition} (${r.data.triageResult.triageLevel} Risk)`;
    }).join("\n");
  },

  async createFamily(name: string, headMemberDetails: Omit<Member, 'id' | 'familyId' | 'role'>): Promise<{ family: Family, head: Member }> {
    const familyId = `FAM-${generateShortId()}`;
    const family: Family = {
      id: familyId,
      name,
      createdAt: Date.now()
    };
    
    await localforage.setItem('current_family', family);

    const headId = `${familyId}-M01`;
    const head: Member = {
      ...headMemberDetails,
      id: headId,
      familyId,
      role: 'head'
    };

    await localforage.setItem('members', [head]);
    return { family, head };
  },

  async getMembers(): Promise<Member[]> {
    const members = await localforage.getItem<Member[]>('members');
    return members || [];
  },

  async addMember(details: Omit<Member, 'id' | 'familyId'>): Promise<Member> {
    const family = await this.getFamily();
    if (!family) throw new Error("No family found");

    const members = await this.getMembers();
    const count = members.length + 1;
    const newId = `${family.id}-M${count.toString().padStart(2, '0')}`;

    const newMember: Member = {
      ...details,
      id: newId,
      familyId: family.id
    };

    members.push(newMember);
    await localforage.setItem('members', members);
    return newMember;
  },

  async saveAssessmentRecord(memberId: string, triageResult: AdaAgentResponse, interviewLog: ChatMessage[]): Promise<HealthRecord> {
    const records = await this.getRecords(memberId);
    
    const newRecord: HealthRecord = {
      id: `REC-${generateShortId()}`,
      memberId,
      type: 'assessment',
      date: Date.now(),
      data: {
        triageResult,
        interviewLog
      }
    };

    records.push(newRecord);
    
    // Save to a global records store or member-specific store.
    // Let's use a single global records array for simplicity in MVP.
    const allRecords = await localforage.getItem<HealthRecord[]>('all_records') || [];
    allRecords.push(newRecord);
    await localforage.setItem('all_records', allRecords);
    
    return newRecord;
  },

  async getRecords(memberId: string): Promise<HealthRecord[]> {
    const allRecords = await localforage.getItem<HealthRecord[]>('all_records') || [];
    return allRecords.filter(r => r.memberId === memberId).sort((a, b) => b.date - a.date);
  },
  
  // Debug / Reset helper
  async clearAllData(): Promise<void> {
    await localforage.clear();
  }
};
