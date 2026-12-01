import { describe, it, expect } from 'vitest';
import { isExplicitNotInterestedMessage } from './intelligence';

describe('isExplicitNotInterestedMessage', () => {
  it('detects explicit disinterest, refusal, and repeated-message annoyance in Hindi, Hinglish & English', () => {
    const positives = [
      'not interested',
      'Not Interested sir',
      'no thanks',
      'No thank you',
      'नो थैंक्स',
      'nahi sikhna hai',
      'mujhe nahi sikhna',
      'नहीं सीखना है',
      'मुझे नहीं सीखना',
      'nahi chahiye',
      'nhi chahiye sir',
      'नहीं चाहिए',
      'course nahi karna hai',
      'join nahi karna',
      'kyun bar bar bhej rahe ho',
      'क्यों बार-बार भेज रहा है',
      'बार बार मैसेज मत भेजो',
      'bar bar msg mat karo',
      'message mat karo',
      'mat bhejo',
      'मत भेजो',
      "don't message me",
      'stop messaging me',
      'unsubscribe',
      'stop',
      'number hatao mera',
      'wrong number',
      'galat number hai',
      'Yaar ye ai bnd kr do aap',
      'faltu message mat bhejo',
    ];

    for (const msg of positives) {
      expect(isExplicitNotInterestedMessage(msg), `Expected TRUE for: "${msg}"`).toBe(true);
    }
  });

  it('does NOT falsely flag casual "no", mid-chat questions, technical issues, or temporary inability', () => {
    const negatives = [
      'no',
      'No',
      'no sir',
      'nahi',
      'Nehi',
      'nope',
      'no problem',
      'no issue sir',
      'no worries',
      'nothing',
      'kuch nahi',
      'my phone no is 9876543210',
      'Pichhli baar bhi login nhi kar paya tha .. is baar bhi ..',
      'Isse achcha direct zoom par rahta ... Login ka server sahi nhi hai.',
      "Run don't",
      'Akdam free nahu hai',
      'free nahi hai kya?',
      'Mai thoda disturb ho gya hu',
      'Isi liye mai aapka class nhi kar pa rha hu',
      'video stop ho gaya hai',
      'galti se payment cancel ho gaya',
      'abhi time nahi hai, kal baat karunga',
      'link open nahi ho raha',
      'why are you added in class',
      'location bejo',
      'Hmm',
    ];

    for (const msg of negatives) {
      expect(isExplicitNotInterestedMessage(msg), `Expected FALSE for: "${msg}"`).toBe(false);
    }
  });
});
