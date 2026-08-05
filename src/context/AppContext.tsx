import React, { createContext, useContext, useState, useEffect, useRef, ReactNode } from 'react';
import { UserProfile, GameOrder, ChatMessage, GameItem, QuickReplyTemplate, StaffAttendanceRecord, FinanceRecord, OrderStatus, UserRole, resolveChatRoomId } from '../types';
import { pb } from '../lib/pocketbase';
import { collection, onSnapshot, query, orderBy, limit, setDoc, doc, updateDoc, deleteDoc, addDoc, writeBatch, getDocs, getDoc, serverTimestamp } from 'firebase/firestore';
import { onAuthStateChanged } from 'firebase/auth';
import { db, auth } from '../lib/firebase';
import { INITIAL_USERS, INITIAL_ORDERS, INITIAL_CHATS, INITIAL_GAME_ITEMS, INITIAL_QUICK_REPLIES, INITIAL_ATTENDANCE, INITIAL_FINANCE } from '../lib/mockData';

interface AppContextType {
  currentUser: UserProfile | null;
  setCurrentUser: (user: UserProfile | null) => void;
  authLoading: boolean;
  users: UserProfile[];
  orders: GameOrder[];
  chats: ChatMessage[];
  items: GameItem[];
  quickReplies: QuickReplyTemplate[];
  attendance: StaffAttendanceRecord[];
  finance: FinanceRecord[];
  isOnlinePB: boolean;
  
  // Anti-Spam Mute System
  mutedUsers: Record<string, number>;
  isUserMuted: (key: string) => boolean;
  getMuteRemainingSeconds: (key: string) => number;
  muteUser: (key: string, minutes?: number) => void;
  unmuteUser: (key: string) => void;

  // Payment & Admin Settings
  adminStatus: 'ONLINE' | 'OFFLINE';
  qrisImageUrl: string;
  danaNumber: string;
  danaName: string;
  storeAvatarUrl: string;
  updatePaymentSettings: (settings: { qrisImageUrl?: string; danaNumber?: string; danaName?: string; adminStatus?: 'ONLINE' | 'OFFLINE'; storeAvatarUrl?: string }) => void;

  // Store Operational Hours & Closed Notice Settings
  storeOpenHour: number;
  storeCloseHour: number;
  storeAutoHours: boolean;
  storeForceStatus: 'AUTO' | 'OPEN' | 'CLOSED';
  storeClosedNoticeText: string;
  isStoreClosed: boolean;
  updateStoreSettings: (settings: { storeOpenHour?: number; storeCloseHour?: number; storeAutoHours?: boolean; storeForceStatus?: 'AUTO' | 'OPEN' | 'CLOSED'; storeClosedNoticeText?: string }) => void;

  // Auth actions
  login: (identity: string, pass: string) => Promise<{ success: boolean; error?: string }>;
  register: (name: string, username: string, phone: string, pass: string) => Promise<{ success: boolean; error?: string }>;
  logout: () => void;
  
  // Order actions
  createOrder: (orderData: Omit<GameOrder, 'id' | 'created' | 'updated'>) => Promise<string>;
  updateOrderStatus: (orderId: string, status: OrderStatus, workerId?: string, workerName?: string) => Promise<void>;
  
  // Chat actions
  sendMessage: (orderId: string, message: string, mediaUrl?: string, mediaType?: 'IMAGE' | 'VIDEO', isQuickReply?: boolean) => Promise<void>;
  clearOrderChats: (orderId: string) => Promise<void>;
  markChatAsRead: (orderId: string, readerRole?: UserRole) => Promise<void>;
  
  // Item actions
  saveItem: (item: GameItem) => void;
  deleteItem: (id: string) => void;
  
  // Quick reply actions
  saveQuickReply: (qr: QuickReplyTemplate) => void;
  deleteQuickReply: (id: string) => void;

  // User/Customer/Staff actions
  custCounter: number;
  getNextCustCode: () => string;
  saveUser: (user: UserProfile) => void;
  deleteUser: (id: string) => void;

  // Order CRUD
  updateOrder: (order: GameOrder) => void;
  deleteOrder: (id: string) => void;

  // Attendance actions
  checkInStaff: (staffId: string, staffName: string) => void;

  // Finance actions
  addFinanceRecord: (record: Omit<FinanceRecord, 'id'>) => void;

  // Rate limiter & captcha state
  submitCount: number;
  lastSubmitTime: number;
  isRateLimited: boolean;
  captchaQuestion: { num1: number; num2: number; op?: string; answer: number };
  refreshCaptcha: () => void;

  // Database Maintenance & Optimization
  optimizeDatabase: () => void;
  resetQuotaExceeded: () => void;

  // Chat Notes
  chatNotes: Record<string, string>;
  saveChatNote: (chatId: string, note: string) => void;
}

const AppContext = createContext<AppContextType | undefined>(undefined);

const safeGetStorage = <T,>(key: string, fallback: T): T => {
  try {
    const item = localStorage.getItem(key);
    if (!item) return fallback;
    return JSON.parse(item);
  } catch {
    return fallback;
  }
};

const compressPayload = (obj: any): any => {
  if (!obj || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) {
    return obj.map(compressPayload);
  }
  const compressed: Record<string, any> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    if (typeof v === 'string') {
      if (v.length > 1500 && (v.startsWith('data:image') || v.startsWith('data:video') || v.startsWith('blob:'))) {
        compressed[k] = '[COMPRESSED_MEDIA]';
      } else {
        compressed[k] = v.trim();
      }
    } else if (typeof v === 'object') {
      compressed[k] = compressPayload(v);
    } else {
      compressed[k] = v;
    }
  }
  return compressed;
};

const cleanFirestorePayload = (obj: any): any => {
  if (!obj || typeof obj !== 'object') return obj;
  if (obj.constructor && obj.constructor.name === 'FieldValue') return obj;
  if (typeof (obj as any).toMillis === 'function' || typeof (obj as any).isEqual === 'function') return obj;
  if (Array.isArray(obj)) {
    return obj.map(cleanFirestorePayload);
  }
  const clean: Record<string, any> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    const valAny = v as any;
    if (typeof v === 'object' && !(v instanceof Date) && !v.constructor?.name?.includes('FieldValue') && typeof valAny.toMillis !== 'function' && typeof valAny.isEqual !== 'function') {
      clean[k] = cleanFirestorePayload(v);
    } else {
      clean[k] = v;
    }
  }
  return clean;
};

const safeSetStorage = (key: string, value: any) => {
  try {
    let valToStore = compressPayload(value);
    if (key === 'entong_orders' && Array.isArray(valToStore)) {
      valToStore = valToStore.slice(-200); // Keep generous recent orders
    } else if (key === 'entong_items' && Array.isArray(valToStore)) {
      valToStore = valToStore.slice(-100);
    }
    const stringified = typeof valToStore === 'string' ? valToStore : JSON.stringify(valToStore);
    localStorage.setItem(key, stringified);
  } catch (e) {
    console.warn(`LocalStorage quota exceeded for ${key}, aggressive trimming...`, e);
    try {
      if (Array.isArray(value)) {
        localStorage.setItem(key, JSON.stringify(value.slice(-30)));
      } else {
        localStorage.setItem(key, JSON.stringify([]));
      }
    } catch (e2) {
      console.error(`Failed to save ${key}`, e2);
    }
  }
};

const isGenericName = (name?: string) => {
  if (!name) return true;
  const n = name.trim().toLowerCase();
  return (
    n === '' ||
    n === 'customer' ||
    n === 'customer baru' ||
    n === 'user' ||
    n === 'guest' ||
    n === 'direct chat' ||
    n === 'order unknown' ||
    n === 'admin' ||
    n === 'owner' ||
    n === 'ceo entong'
  );
};

export const syncAndRenumberCustomers = (
  rawUsers: UserProfile[],
  rawOrders: GameOrder[],
  rawChats: ChatMessage[]
): { users: UserProfile[]; orders: GameOrder[]; chats: ChatMessage[]; nextCounter: number } => {
  let updatedUsers: UserProfile[] = Array.isArray(rawUsers) ? [...rawUsers] : [];

  // 1. Ensure all chat senders with CUSTOMER role exist as users in updatedUsers
  if (Array.isArray(rawChats)) {
    rawChats.forEach(c => {
      if (c.sender_role === 'CUSTOMER' && c.sender_id) {
        const exists = updatedUsers.some(u => 
          u.id === c.sender_id || 
          (u.username && c.sender_name && u.username.toLowerCase() === c.sender_name.toLowerCase()) ||
          (u.name && c.sender_name && !isGenericName(c.sender_name) && u.name.toLowerCase() === c.sender_name.toLowerCase())
        );
        if (!exists) {
          let clean = c.sender_name || 'Customer';
          if (clean.includes(' - ')) {
            clean = clean.split(' - ').slice(1).join(' - ');
          } else if (/^Cust-\d+$/i.test(clean) || clean.startsWith('Cust-')) {
            clean = clean.replace(/^Cust-\d+\s*-?\s*/i, '');
          }
          clean = clean.trim();
          if (isGenericName(clean)) clean = '';
          const newUser: UserProfile = {
            id: c.sender_id,
            username: clean ? clean.toLowerCase().replace(/[^a-z0-9_]/g, '_') : 'cust_' + Date.now(),
            password: '123456',
            name: clean || 'Customer',
            email: `${c.sender_id}@entongchat.local`,
            phone: '',
            role: 'CUSTOMER',
            created: c.created || new Date().toISOString()
          };
          updatedUsers.push(newUser);
        }
      }
    });
  }

  // 2. Ensure all order customers exist as users in updatedUsers
  if (Array.isArray(rawOrders)) {
    rawOrders.forEach(o => {
      if (o.customer_id) {
        const exists = updatedUsers.some(u => 
          u.id === o.customer_id || 
          (u.username && o.customer_name && u.username.toLowerCase() === o.customer_name.toLowerCase()) ||
          (u.name && o.customer_name && !isGenericName(o.customer_name) && u.name.toLowerCase() === o.customer_name.toLowerCase())
        );
        if (!exists) {
          let clean = o.customer_name || 'Customer';
          if (clean.includes(' - ')) {
            clean = clean.split(' - ').slice(1).join(' - ');
          } else if (/^Cust-\d+$/i.test(clean) || clean.startsWith('Cust-')) {
            clean = clean.replace(/^Cust-\d+\s*-?\s*/i, '');
          }
          clean = clean.trim();
          if (isGenericName(clean)) clean = '';
          const newUser: UserProfile = {
            id: o.customer_id,
            username: clean ? clean.toLowerCase().replace(/[^a-z0-9_]/g, '_') : 'cust_' + Date.now(),
            password: '123456',
            name: clean || 'Customer',
            email: `${o.customer_id}@entongchat.local`,
            phone: o.customer_phone || '',
            role: 'CUSTOMER',
            created: o.created || new Date().toISOString()
          };
          updatedUsers.push(newUser);
        }
      }
    });
  }

  // 3. Stable Cust Code Assignment
  // Find highest existing Cust-XXXX number among all users
  let maxExistingNum = 3000;
  updatedUsers.forEach(u => {
    if (u.name) {
      const match = u.name.match(/^Cust-(\d+)/i);
      if (match) {
        const num = parseInt(match[1], 10);
        if (!isNaN(num) && num > maxExistingNum) {
          maxExistingNum = num;
        }
      }
    }
  });

  let counter = maxExistingNum + 1;
  const oldToNewNameMap: Record<string, string> = {};
  const userIdToNewNameMap: Record<string, string> = {};

  const nonCustomers = updatedUsers.filter(u => u.role !== 'CUSTOMER');
  const customers = updatedUsers.filter(u => u.role === 'CUSTOMER');

  // Stably sort customers by creation timestamp or id
  customers.sort((a, b) => {
    const timeA = a.created ? new Date(a.created).getTime() : 0;
    const timeB = b.created ? new Date(b.created).getTime() : 0;
    if (timeA !== timeB) return timeA - timeB;
    return (a.id || '').localeCompare(b.id || '');
  });

  const finalUsersList: UserProfile[] = [...nonCustomers];

  customers.forEach(u => {
    let rawName = u.name || '';
    let existingCode = '';
    const codeMatch = rawName.match(/^(Cust-\d+)/i);
    if (codeMatch) {
      existingCode = codeMatch[1].toUpperCase();
    }

    let cleanName = rawName;
    if (cleanName.includes(' - ')) {
      cleanName = cleanName.split(' - ').slice(1).join(' - ');
    } else if (/^Cust-\d+/i.test(cleanName)) {
      cleanName = cleanName.replace(/^Cust-\d+\s*-?\s*/i, '');
    }
    cleanName = cleanName.trim();

    // Clean up cleanName if generic or auto-generated cust_ string
    if (isGenericName(cleanName) || /^cust[_\-0-9]/i.test(cleanName)) {
      cleanName = '';
    }

    // If cleanName is empty, fallback to non-generic u.username if available
    if (!cleanName && u.username && !isGenericName(u.username) && !/^cust[_\-0-9]/i.test(u.username)) {
      cleanName = u.username.trim();
    }

    let assignedCode = existingCode;
    if (!assignedCode) {
      assignedCode = `Cust-${counter}`;
      counter++;
    }

    const finalName = cleanName ? `${assignedCode} - ${cleanName}` : assignedCode;

    if (rawName && !isGenericName(rawName)) {
      oldToNewNameMap[rawName] = finalName;
    }
    if (u.username && !isGenericName(u.username)) {
      oldToNewNameMap[u.username] = finalName;
    }
    userIdToNewNameMap[u.id] = finalName;

    finalUsersList.push({
      ...u,
      name: finalName
    });
  });

  // 4. Update orders with the new customer names
  const updatedOrders = (Array.isArray(rawOrders) ? rawOrders : []).map(o => {
    let newName = userIdToNewNameMap[o.customer_id];
    if (!newName && o.customer_name) {
      const matchedUser = finalUsersList.find(u => 
        u.id === o.customer_id ||
        (u.username && u.username.toLowerCase() === o.customer_name.toLowerCase()) ||
        (u.name && u.name.toLowerCase() === o.customer_name.toLowerCase()) ||
        (u.phone && o.customer_phone && u.phone === o.customer_phone)
      );
      if (matchedUser) {
        newName = matchedUser.name;
      } else if (!isGenericName(o.customer_name)) {
        newName = oldToNewNameMap[o.customer_name];
      }
    }
    const matchedUser = finalUsersList.find(u => u.id === o.customer_id || (newName && u.name === newName));
    return {
      ...o,
      customer_name: newName || o.customer_name,
      customer_phone: (matchedUser && matchedUser.phone) ? matchedUser.phone : o.customer_phone
    };
  });

  // 5. Update chats with the new customer names
  const updatedChats = (Array.isArray(rawChats) ? rawChats : []).map(c => {
    if (c.sender_role === 'CUSTOMER') {
      let newName = c.sender_id ? userIdToNewNameMap[c.sender_id] : undefined;
      if (!newName && c.sender_name) {
        const matchedUser = finalUsersList.find(u => 
          u.id === c.sender_id ||
          (u.username && u.username.toLowerCase() === c.sender_name.toLowerCase()) ||
          (u.name && u.name.toLowerCase() === c.sender_name.toLowerCase())
        );
        if (matchedUser) {
          newName = matchedUser.name;
        } else if (!isGenericName(c.sender_name)) {
          newName = oldToNewNameMap[c.sender_name];
        }
      }
      if (!newName && c.order_id) {
        const matchedOrd = updatedOrders.find(o => o.id === c.order_id);
        if (matchedOrd && matchedOrd.customer_name) {
          newName = matchedOrd.customer_name;
        }
      }
      return {
        ...c,
        sender_name: newName || c.sender_name
      };
    }
    return c;
  });

  try {
    localStorage.setItem('entong_cust_counter', counter.toString());
    safeSetStorage('entong_users', finalUsersList);
    safeSetStorage('entong_orders', updatedOrders);
    safeSetStorage('entong_chats', updatedChats);
  } catch {}

  return {
    users: finalUsersList,
    orders: updatedOrders,
    chats: updatedChats,
    nextCounter: counter
  };
};

export const AppProvider = ({ children }: { children: ReactNode }) => {
  const initialData = (() => {
    const rawUsers = safeGetStorage('entong_users', INITIAL_USERS);
    const rawOrders = safeGetStorage('entong_orders', INITIAL_ORDERS);
    const rawChats = safeGetStorage('entong_chats', INITIAL_CHATS);
    return syncAndRenumberCustomers(rawUsers, rawOrders, rawChats);
  })();

  const [currentUser, setCurrentUser] = useState<UserProfile | null>(() => {
    const saved = safeGetStorage('entong_current_user', null);
    if (saved && saved.role === 'CUSTOMER') {
      const fresh = initialData.users.find(u => u.id === saved.id);
      if (fresh) return fresh;
    }
    return saved;
  });

  const [authLoading, setAuthLoading] = useState<boolean>(true);

  useEffect(() => {
    const unsubscribeAuth = onAuthStateChanged(auth, (fbUser) => {
      setAuthLoading(false);
    });
    return () => unsubscribeAuth();
  }, []);

  const [users, setUsers] = useState<UserProfile[]>(initialData.users);
  const [orders, setOrders] = useState<GameOrder[]>(initialData.orders);
  const [chats, setChats] = useState<ChatMessage[]>(initialData.chats);

  const lastAdminHeartbeatRef = useRef<number>(0);
  const currentUserRef = useRef<UserProfile | null>(currentUser);
  const usersRef = useRef<UserProfile[]>(users);
  const ordersRef = useRef<GameOrder[]>(orders);
  const chatsRef = useRef<ChatMessage[]>(chats);
  const cleanedCompletedOrderIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => { currentUserRef.current = currentUser; }, [currentUser]);
  useEffect(() => { usersRef.current = users; }, [users]);
  useEffect(() => { ordersRef.current = orders; }, [orders]);
  useEffect(() => { chatsRef.current = chats; }, [chats]);

  const [items, setItems] = useState<GameItem[]>(() => {
    return safeGetStorage('entong_items', INITIAL_GAME_ITEMS);
  });

  const [quickReplies, setQuickReplies] = useState<QuickReplyTemplate[]>(() => {
    return safeGetStorage('entong_qrs', INITIAL_QUICK_REPLIES);
  });

  const [attendance, setAttendance] = useState<StaffAttendanceRecord[]>(() => {
    return safeGetStorage('entong_attendance', INITIAL_ATTENDANCE);
  });

  const [finance, setFinance] = useState<FinanceRecord[]>(() => {
    return safeGetStorage('entong_finance', INITIAL_FINANCE);
  });

  const [chatNotes, setChatNotes] = useState<Record<string, string>>(() => {
    return safeGetStorage('entong_chat_notes', {});
  });

  const saveChatNote = (chatId: string, note: string) => {
    setChatNotes(prev => {
      const next = { ...prev, [chatId]: note };
      safeSetStorage('entong_chat_notes', next);
      return next;
    });
  };

  const [isOnlinePB, setIsOnlinePB] = useState<boolean>(false);

  enum OperationType {
    CREATE = 'create',
    UPDATE = 'update',
    DELETE = 'delete',
    LIST = 'list',
    GET = 'get',
    WRITE = 'write',
  }

  function handleFirestoreError(error: unknown, operationType: OperationType, path: string | null) {
    const errMessage = error instanceof Error ? error.message : String(error);
    
    if (errMessage.includes('resource-exhausted') || errMessage.includes('Quota')) {
      console.warn('Firestore Quota notice:', path, errMessage);
    } else if (errMessage.includes('unavailable') || errMessage.includes('Could not reach Cloud Firestore')) {
      console.warn(`Firestore Network notice (${operationType} on ${path}): Client operating in offline/retry mode.`);
    } else {
      console.error(`Firestore Error: ${operationType} on ${path}: ${errMessage}`);
    }
  }

  // Admin & Payment Settings State
  const [orderCounter, setOrderCounter] = useState<number>(() => {
    try {
      const saved = localStorage.getItem('entong_order_counter');
      return saved ? parseInt(saved, 10) : 20002;
    } catch {
      return 20002;
    }
  });

  const [custCounter, setCustCounter] = useState<number>(initialData.nextCounter);

  const getNextCustCode = (currentList?: UserProfile[]): string => {
    const targetUsers = currentList || users;
    let maxNum = 3000;
    if (Array.isArray(targetUsers)) {
      targetUsers.forEach(u => {
        if (u.role === 'CUSTOMER' && u.name) {
          const match = u.name.match(/Cust-(\d+)/i);
          if (match) {
            const num = parseInt(match[1], 10);
            if (!isNaN(num) && num > maxNum) {
              maxNum = num;
            }
          }
        }
      });
    }
    const nextNum = maxNum + 1;
    setCustCounter(nextNum + 1);
    try {
      localStorage.setItem('entong_cust_counter', (nextNum + 1).toString());
    } catch {}
    return `Cust-${nextNum}`;
  };

  // Anti-Spam Mute System State
  const [mutedUsers, setMutedUsers] = useState<Record<string, number>>(() => {
    return safeGetStorage('entong_muted_users', {});
  });

  useEffect(() => {
    safeSetStorage('entong_muted_users', mutedUsers);
  }, [mutedUsers]);

  const isUserMuted = (key: string): boolean => {
    if (!key) return false;
    const until = mutedUsers[key];
    if (!until) return false;
    if (Date.now() >= until) {
      return false;
    }
    return true;
  };

  const getMuteRemainingSeconds = (key: string): number => {
    if (!key) return 0;
    const until = mutedUsers[key];
    if (!until) return 0;
    const diff = Math.ceil((until - Date.now()) / 1000);
    return diff > 0 ? diff : 0;
  };

  const muteUser = (key: string, minutes: number = 15) => {
    if (!key) return;
    const until = Date.now() + minutes * 60 * 1000;
    setMutedUsers(prev => ({
      ...prev,
      [key]: until
    }));
  };

  const unmuteUser = (key: string) => {
    if (!key) return;
    setMutedUsers(prev => {
      const copy = { ...prev };
      delete copy[key];
      return copy;
    });
  };

  const [adminStatus, setAdminStatus] = useState<'ONLINE' | 'OFFLINE'>(() => {
    try {
      return (localStorage.getItem('entong_admin_status') as 'ONLINE' | 'OFFLINE') || 'ONLINE';
    } catch {
      return 'ONLINE';
    }
  });

  // Realtime Admin/Staff Online Presence Sync (Heartbeat)
  useEffect(() => {
    let interval: any;
    const isStaff = currentUser?.role === 'ADMIN' || currentUser?.role === 'OWNER' || currentUser?.role === 'WORKER';
    
    const syncAdminPresence = async () => {
      if (isStaff && document.visibilityState === 'visible') {
        const now = Date.now();
        try {
          await setDoc(doc(db, 'settings', 'admin_status'), {
            last_heartbeat: now,
            status: 'ONLINE'
          }, { merge: true });
        } catch (err) {
          console.log('Firebase heartbeat error', err);
        }
      }
    };

    if (isStaff) {
      syncAdminPresence();
      interval = setInterval(syncAdminPresence, 60000); // 60 seconds heartbeat to conserve Firestore write quota
    }

    return () => {
      if (interval) clearInterval(interval);
    };
  }, [currentUser]);
  const [qrisImageUrl, setQrisImageUrl] = useState<string>(() => {
    try {
      return localStorage.getItem('entong_qris_url') || 'https://images.unsplash.com/photo-1628155930542-3c7a64e2c833?auto=format&fit=crop&w=600&q=80';
    } catch {
      return 'https://images.unsplash.com/photo-1628155930542-3c7a64e2c833?auto=format&fit=crop&w=600&q=80';
    }
  });
  const [danaNumber, setDanaNumber] = useState<string>(() => {
    try {
      return localStorage.getItem('entong_dana_num') || '0812-3456-7890';
    } catch {
      return '0812-3456-7890';
    }
  });
  const [danaName, setDanaName] = useState<string>(() => {
    try {
      return localStorage.getItem('entong_dana_name') || 'ENTONG CHAT OFFICIAL';
    } catch {
      return 'ENTONG CHAT OFFICIAL';
    }
  });
  const [storeAvatarUrl, setStoreAvatarUrl] = useState<string>(() => {
    try {
      return localStorage.getItem('entong_store_avatar') || '';
    } catch {
      return '';
    }
  });

  const updatePaymentSettings = async (settings: { qrisImageUrl?: string; danaNumber?: string; danaName?: string; adminStatus?: 'ONLINE' | 'OFFLINE'; storeAvatarUrl?: string }) => {
    if (settings.adminStatus !== undefined) {
      setAdminStatus(settings.adminStatus);
      safeSetStorage('entong_admin_status', settings.adminStatus);
      try {
        if (settings.adminStatus === 'OFFLINE') {
          await setDoc(doc(db, 'settings', 'admin_status'), {
            status: 'OFFLINE',
            last_heartbeat: 0
          }, { merge: true });
        } else {
          await setDoc(doc(db, 'settings', 'admin_status'), {
            status: 'ONLINE',
            last_heartbeat: Date.now()
          }, { merge: true });
        }
      } catch (e) {
        console.log('Update admin status error:', e);
      }
    }
    const paymentUpdates: any = {};
    if (settings.qrisImageUrl !== undefined) {
      setQrisImageUrl(settings.qrisImageUrl);
      safeSetStorage('entong_qris_url', settings.qrisImageUrl);
      paymentUpdates.qrisImageUrl = settings.qrisImageUrl;
    }
    if (settings.danaNumber !== undefined) {
      setDanaNumber(settings.danaNumber);
      safeSetStorage('entong_dana_num', settings.danaNumber);
      paymentUpdates.danaNumber = settings.danaNumber;
    }
    if (settings.danaName !== undefined) {
      setDanaName(settings.danaName);
      safeSetStorage('entong_dana_name', settings.danaName);
      paymentUpdates.danaName = settings.danaName;
    }
    if (settings.storeAvatarUrl !== undefined) {
      setStoreAvatarUrl(settings.storeAvatarUrl);
      safeSetStorage('entong_store_avatar', settings.storeAvatarUrl);
      paymentUpdates.storeAvatarUrl = settings.storeAvatarUrl;
    }
    if (isOnlinePB && Object.keys(paymentUpdates).length > 0) {
      try {
        await setDoc(doc(db, 'settings', 'payment'), paymentUpdates, { merge: true });
      } catch (e) {
        console.log('Firebase payment settings save error:', e);
      }
    }
  };

  // Store Operational Hours State (09.00 - 23.00 WIB default)
  const [storeOpenHour, setStoreOpenHour] = useState<number>(() => {
    try {
      const saved = localStorage.getItem('entong_store_open_hour');
      return saved !== null ? parseInt(saved, 10) : 9;
    } catch {
      return 9;
    }
  });

  const [storeCloseHour, setStoreCloseHour] = useState<number>(() => {
    try {
      const saved = localStorage.getItem('entong_store_close_hour');
      return saved !== null ? parseInt(saved, 10) : 23;
    } catch {
      return 23;
    }
  });

  const [storeAutoHours, setStoreAutoHours] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem('entong_store_auto_hours');
      return saved !== null ? saved === 'true' : true;
    } catch {
      return true;
    }
  });

  const [storeForceStatus, setStoreForceStatus] = useState<'AUTO' | 'OPEN' | 'CLOSED'>(() => {
    try {
      return (localStorage.getItem('entong_store_force_status') as any) || 'AUTO';
    } catch {
      return 'AUTO';
    }
  });

  const [storeClosedNoticeText, setStoreClosedNoticeText] = useState<string>(() => {
    try {
      return localStorage.getItem('entong_store_closed_notice') || '';
    } catch {
      return '';
    }
  });

  // Calculate whether store is currently closed based on WIB time (UTC+7)
  const isStoreClosed = React.useMemo(() => {
    if (storeForceStatus === 'OPEN') return false;
    if (storeForceStatus === 'CLOSED') return true;
    if (!storeAutoHours) return false;

    const now = new Date();
    const utcMs = now.getTime() + (now.getTimezoneOffset() * 60000);
    const wibMs = utcMs + (7 * 3600000);
    const wibDate = new Date(wibMs);
    const wibHour = wibDate.getHours();

    if (storeOpenHour < storeCloseHour) {
      return wibHour < storeOpenHour || wibHour >= storeCloseHour;
    } else {
      return wibHour < storeOpenHour && wibHour >= storeCloseHour;
    }
  }, [storeOpenHour, storeCloseHour, storeAutoHours, storeForceStatus]);

  const updateStoreSettings = async (settings: {
    storeOpenHour?: number;
    storeCloseHour?: number;
    storeAutoHours?: boolean;
    storeForceStatus?: 'AUTO' | 'OPEN' | 'CLOSED';
    storeClosedNoticeText?: string;
  }) => {
    const updates: any = {};
    if (settings.storeOpenHour !== undefined) {
      setStoreOpenHour(settings.storeOpenHour);
      safeSetStorage('entong_store_open_hour', settings.storeOpenHour);
      updates.storeOpenHour = settings.storeOpenHour;
    }
    if (settings.storeCloseHour !== undefined) {
      setStoreCloseHour(settings.storeCloseHour);
      safeSetStorage('entong_store_close_hour', settings.storeCloseHour);
      updates.storeCloseHour = settings.storeCloseHour;
    }
    if (settings.storeAutoHours !== undefined) {
      setStoreAutoHours(settings.storeAutoHours);
      safeSetStorage('entong_store_auto_hours', settings.storeAutoHours);
      updates.storeAutoHours = settings.storeAutoHours;
    }
    if (settings.storeForceStatus !== undefined) {
      setStoreForceStatus(settings.storeForceStatus);
      safeSetStorage('entong_store_force_status', settings.storeForceStatus);
      updates.storeForceStatus = settings.storeForceStatus;
    }
    if (settings.storeClosedNoticeText !== undefined) {
      setStoreClosedNoticeText(settings.storeClosedNoticeText);
      safeSetStorage('entong_store_closed_notice', settings.storeClosedNoticeText);
      updates.storeClosedNoticeText = settings.storeClosedNoticeText;
    }

    if (Object.keys(updates).length > 0) {
      try {
        await setDoc(doc(db, 'settings', 'store_hours'), updates, { merge: true });
      } catch (e) {
        console.log('Firebase store settings save error:', e);
      }
      try {
        window.dispatchEvent(new Event('storage'));
      } catch {}
    }
  };

  // Rate Limiter & Captcha
  const [submitCount, setSubmitCount] = useState<number>(0);
  const [lastSubmitTime, setLastSubmitTime] = useState<number>(0);
  const [isRateLimited, setIsRateLimited] = useState<boolean>(false);
  const [captchaQuestion, setCaptchaQuestion] = useState({ num1: 3, num2: 4, op: '+', answer: 7 });

  const refreshCaptcha = () => {
    const ops = ['+', '-', 'x'];
    const op = ops[Math.floor(Math.random() * ops.length)];
    let n1 = Math.floor(Math.random() * 8) + 2; // 2 to 9
    let n2 = Math.floor(Math.random() * 6) + 1; // 1 to 6
    let answer = 7;
    if (op === '+') {
      answer = n1 + n2;
    } else if (op === '-') {
      if (n1 < n2) { const t = n1; n1 = n2; n2 = t; }
      answer = n1 - n2;
    } else {
      n1 = Math.floor(Math.random() * 5) + 1; // 1 to 5
      n2 = Math.floor(Math.random() * 5) + 1; // 1 to 5
      answer = n1 * n2;
    }
    setCaptchaQuestion({ num1: n1, num2: n2, op, answer });
  };

  // Check rate limit before sensitive actions
  const checkRateLimit = (): boolean => {
    const now = Date.now();
    if (now - lastSubmitTime > 60000) {
      // Reset window after 1 minute
      setSubmitCount(1);
      setLastSubmitTime(now);
      setIsRateLimited(false);
      return true;
    }
    if (submitCount >= 3) {
      setIsRateLimited(true);
      return false;
    }
    setSubmitCount(c => c + 1);
    return true;
  };

  // Save to localStorage whenever state changes
  useEffect(() => {
    if (currentUser) {
      safeSetStorage('entong_current_user', currentUser);
    } else {
      try { localStorage.removeItem('entong_current_user'); } catch {}
    }
  }, [currentUser]);

  useEffect(() => {
    safeSetStorage('entong_users', users);
    safeSetStorage('entong_orders', orders);
    safeSetStorage('entong_chats', chats);
    safeSetStorage('entong_items', items);
    safeSetStorage('entong_qrs', quickReplies);
    safeSetStorage('entong_attendance', attendance);
    safeSetStorage('entong_finance', finance);
  }, [users, orders, chats, items, quickReplies, attendance, finance]);

  // Connect to Firebase Firestore Realtime (100% onSnapshot Architecture)
  useEffect(() => {
    try {
      localStorage.removeItem('firestore_quota_exceeded');
    } catch {}
    setIsOnlinePB(true);

    // 1. Realtime Users Listener
    console.log('Mounting Users Listener...');
    const qUsers = query(collection(db, 'users'), limit(1000));
    const unsubscribeUsers = onSnapshot(qUsers, (snap) => {
      const userDocs = snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as UserProfile));
      const res = syncAndRenumberCustomers(userDocs, ordersRef.current, chatsRef.current);
      setUsers(res.users);
      setOrders(res.orders);
      setChats(res.chats);

      // Realtime update currentUser state if matching profile updated
      if (currentUserRef.current) {
        const updatedSelf = res.users.find(u => u.id === currentUserRef.current?.id || u.username === currentUserRef.current?.username);
        if (updatedSelf) {
          setCurrentUser(updatedSelf);
          safeSetStorage('entong_current_user', updatedSelf);
        }
      }
    }, (error) => {
      console.error("🔥 ERROR SNAPSHOT USERS:", error.message, error.code, error);
      handleFirestoreError(error, OperationType.LIST, 'users');
    });

    // 2. Realtime Admin Status Sync & Ticker
    console.log('Mounting Admin Status Listener...');
    const unsubscribeAdminStatus = onSnapshot(doc(db, 'settings', 'admin_status'), (adminSnap) => {
      if (adminSnap.exists()) {
        const data = adminSnap.data();
        const hb = data.last_heartbeat || 0;
        lastAdminHeartbeatRef.current = hb;
        const isAlive = (Date.now() - hb) < 20000;
        const statusVal = isAlive ? 'ONLINE' : 'OFFLINE';
        setAdminStatus(statusVal);
        safeSetStorage('entong_admin_status', statusVal);
      }
    }, (error) => {
      console.error("🔥 ERROR SNAPSHOT ADMIN STATUS:", error.message, error.code, error);
      handleFirestoreError(error, OperationType.GET, 'settings/admin_status');
    });

    const adminTicker = setInterval(() => {
      const hb = lastAdminHeartbeatRef.current;
      const isAlive = (Date.now() - hb) < 20000;
      const statusVal = isAlive ? 'ONLINE' : 'OFFLINE';
      setAdminStatus(prev => {
        if (prev !== statusVal) {
          safeSetStorage('entong_admin_status', statusVal);
          return statusVal;
        }
        return prev;
      });
    }, 4000);

    // 3. Realtime Orders Listener
    console.log('Mounting Orders Listener...');
    const qOrders = query(collection(db, 'orders'), limit(200));
    const unsubscribeOrders = onSnapshot(qOrders, (snap) => {
      const docs = snap.docs.map(doc => {
        const o = doc.data();
        return {
          id: doc.id,
          customer_id: o.customer_id ?? '',
          customer_name: o.expand?.customer_id?.name || o.expand?.customer_id?.nama || o?.customer_name || o?.name || o?.nama || 'Customer',
          customer_phone: o.expand?.customer_id?.phone || o.expand?.customer_id?.hp || o?.customer_phone || o?.phone || o?.hp || '',
          game_name: o.game_name ?? 'Game',
          package_name: o.package_name ?? 'Package',
          price: o.price ?? 0,
          status: o.status ?? 'BOOKING',
          game_username: o.game_username ?? '',
          game_password: o.game_password ?? '',
          login_method: o.login_method ?? 'Moonton',
          note: o.note ?? '',
          worker_id: o.worker_id ?? '',
          worker_name: o.worker_name ?? '',
          payment_method: o.payment_method || 'QRIS',
          payment_proof: o.payment_proof || '',
          created: o.created || new Date().toISOString(),
          updated: o.updated || new Date().toISOString()
        } as GameOrder;
      });
      // Sort orders by created timestamp descending
      docs.sort((a, b) => new Date(b.created).getTime() - new Date(a.created).getTime());
      const res = syncAndRenumberCustomers(usersRef.current, docs, chatsRef.current);
      setOrders(res.orders);
      setUsers(res.users);
      setChats(res.chats);
    }, (error) => {
      console.error("🔥 ERROR SNAPSHOT ORDERS:", error.message, error.code, error);
      handleFirestoreError(error, OperationType.LIST, 'orders');
    });

    // 4. Realtime Chats Listener (Two-way multi-device messaging)
    console.log('Mounting Chat Listener...');
    const qChats = query(collection(db, 'chats'), limit(500));
    const unsubscribeChats = onSnapshot(qChats, (snap) => {
      const docs = snap.docs.map(doc => {
        // Skip root message docs if any legacy ones exist
        if (doc.id.startsWith('msg-')) return null;

        const c = doc.data({ serverTimestamps: 'estimate' }) || {};
        const timestampDate = c.timestamp?.toDate ? c.timestamp.toDate() : (c.timestamp ? new Date(c.timestamp) : new Date());
        const createdIso = c.created || c.updated_at || (timestampDate && !isNaN(timestampDate.getTime()) ? timestampDate.toISOString() : new Date().toISOString());
        return {
          id: doc.id,
          order_id: doc.id || c.order_id || c.expand?.order_id?.id || c?.chat_id || c?.chat || '',
          sender_id: c.last_sender_id || c.sender_id || '',
          sender_name: c.last_sender_name || c.sender_name || c.customer_name || 'User',
          sender_role: c.last_sender_role || c.sender_role || 'CUSTOMER',
          customer_id: c.customer_id || '',
          customer_name: c.customer_name || '',
          customer_phone: c.customer_phone || '',
          customer_username: c.customer_username || '',
          message: c?.last_message || c?.message || c?.text || c?.pesan || c?.content || '',
          media_url: c.media_url ?? '',
          media_type: c.media_type ?? undefined,
          is_read: c.is_read_admin !== undefined ? !c.is_read_admin : !!c.is_read,
          created: createdIso
        } as ChatMessage;
      }).filter(Boolean) as ChatMessage[];
      // Sort chats ascending by timestamp
      docs.sort((a, b) => {
        const timeA = a.created ? new Date(a.created).getTime() : 0;
        const timeB = b.created ? new Date(b.created).getTime() : 0;
        return (isNaN(timeA) ? Date.now() : timeA) - (isNaN(timeB) ? Date.now() : timeB);
      });
      const res = syncAndRenumberCustomers(usersRef.current, ordersRef.current, docs);
      chatsRef.current = res.chats;
      setChats(res.chats);
      setUsers(res.users);
      setOrders(res.orders);
    }, (error) => {
      console.error("🔥 ERROR SNAPSHOT CHAT:", error.message, error.code, error);
      handleFirestoreError(error, OperationType.LIST, 'chats');
    });

    // 5. Realtime Items / Catalog Listener (Public Sync across all devices)
    console.log('Mounting Items Listener...');
    const qItems = query(collection(db, 'items'), limit(100));
    const unsubscribeItems = onSnapshot(qItems, async (snap) => {
      if (snap.empty) {
        try {
          for (const item of INITIAL_GAME_ITEMS) {
            const { id, ...itemWithoutId } = item;
            await setDoc(doc(db, 'items', id), {
              ...itemWithoutId,
              created: new Date().toISOString()
            }, { merge: true });
          }
        } catch (e) {
          console.log('Seed initial items error:', e);
        }
        return;
      }
      const docs = snap.docs.map(doc => {
        const i = doc.data();
        return {
          id: doc.id,
          game_name: i.game_name ?? '',
          package_name: i.package_name ?? '',
          price: i.price ?? 0,
          category: i.category ?? 'Joki',
          image_url: i.image_url ?? '',
          stock: i.stock ?? 999,
          sold_count: i.sold_count ?? 0,
          description: i.description ?? '',
          estimated_time: i.estimated_time || '1-2 Jam',
          is_closed: !!i.is_closed
        } as GameItem;
      });
      setItems(docs);
    }, (error) => {
      console.error("🔥 ERROR SNAPSHOT ITEMS:", error.message, error.code, error);
      handleFirestoreError(error, OperationType.LIST, 'items');
    });

    // 6. Realtime QuickReplies Listener
    console.log('Mounting QuickReplies Listener...');
    const qQRs = query(collection(db, 'quickReplies'), limit(100));
    const unsubscribeQuickReplies = onSnapshot(qQRs, (snap) => {
      const docs = snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as QuickReplyTemplate));
      setQuickReplies(docs);
    }, (error) => {
      console.error("🔥 ERROR SNAPSHOT QUICK REPLIES:", error.message, error.code, error);
      handleFirestoreError(error, OperationType.LIST, 'quickReplies');
    });

    // 7. Realtime Finance Listener
    console.log('Mounting Finance Listener...');
    const qFinance = query(collection(db, 'finance'), limit(100));
    const unsubscribeFinance = onSnapshot(qFinance, (snap) => {
      const docs = snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as FinanceRecord));
      docs.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
      setFinance(docs);
    }, (error) => {
      console.error("🔥 ERROR SNAPSHOT FINANCE:", error.message, error.code, error);
      handleFirestoreError(error, OperationType.LIST, 'finance');
    });

    // 8. Realtime Attendance Listener
    console.log('Mounting Attendance Listener...');
    const qAttendance = query(collection(db, 'attendance'), limit(100));
    const unsubscribeAttendance = onSnapshot(qAttendance, (snap) => {
      const docs = snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as StaffAttendanceRecord));
      docs.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
      setAttendance(docs);
    }, (error) => {
      console.error("🔥 ERROR SNAPSHOT ATTENDANCE:", error.message, error.code, error);
      handleFirestoreError(error, OperationType.LIST, 'attendance');
    });

    // 9. Realtime Payment Settings Listener
    console.log('Mounting Payment Settings Listener...');
    const unsubscribePayment = onSnapshot(doc(db, 'settings', 'payment'), (docSnap) => {
      if (docSnap.exists()) {
        const data = docSnap.data();
        if (data.qrisImageUrl) {
          setQrisImageUrl(data.qrisImageUrl);
          safeSetStorage('entong_qris_url', data.qrisImageUrl);
        }
        if (data.danaNumber) {
          setDanaNumber(data.danaNumber);
          safeSetStorage('entong_dana_num', data.danaNumber);
        }
        if (data.danaName) {
          setDanaName(data.danaName);
          safeSetStorage('entong_dana_name', data.danaName);
        }
        if (data.storeAvatarUrl !== undefined) {
          setStoreAvatarUrl(data.storeAvatarUrl);
          safeSetStorage('entong_store_avatar', data.storeAvatarUrl);
        }
      }
    }, (error) => {
      console.error("🔥 ERROR SNAPSHOT PAYMENT:", error.message, error.code, error);
      handleFirestoreError(error, OperationType.GET, 'settings/payment');
    });

    // 10. Realtime Store Hours Settings Listener
    console.log('Mounting Store Hours Listener...');
    const unsubscribeStoreHours = onSnapshot(doc(db, 'settings', 'store_hours'), (docSnap) => {
      if (docSnap.exists()) {
        const data = docSnap.data();
        if (data.storeOpenHour !== undefined) {
          const val = Number(data.storeOpenHour);
          setStoreOpenHour(val);
          safeSetStorage('entong_store_open_hour', val);
        }
        if (data.storeCloseHour !== undefined) {
          const val = Number(data.storeCloseHour);
          setStoreCloseHour(val);
          safeSetStorage('entong_store_close_hour', val);
        }
        if (data.storeAutoHours !== undefined) {
          const val = Boolean(data.storeAutoHours);
          setStoreAutoHours(val);
          safeSetStorage('entong_store_auto_hours', val);
        }
        if (data.storeForceStatus !== undefined) {
          setStoreForceStatus(data.storeForceStatus);
          safeSetStorage('entong_store_force_status', data.storeForceStatus);
        }
        if (data.storeClosedNoticeText !== undefined) {
          setStoreClosedNoticeText(data.storeClosedNoticeText);
          safeSetStorage('entong_store_closed_notice', data.storeClosedNoticeText);
        }
      }
    }, (error) => {
      console.error("🔥 ERROR SNAPSHOT STORE HOURS:", error.message, error.code, error);
      handleFirestoreError(error, OperationType.GET, 'settings/store_hours');
    });

    const handleStorageChange = () => {
      try {
        const savedOpen = localStorage.getItem('entong_store_open_hour');
        if (savedOpen !== null) setStoreOpenHour(parseInt(savedOpen, 10));
        const savedClose = localStorage.getItem('entong_store_close_hour');
        if (savedClose !== null) setStoreCloseHour(parseInt(savedClose, 10));
        const savedAuto = localStorage.getItem('entong_store_auto_hours');
        if (savedAuto !== null) setStoreAutoHours(savedAuto === 'true');
        const savedForce = localStorage.getItem('entong_store_force_status');
        if (savedForce) setStoreForceStatus(savedForce as any);
        const savedNotice = localStorage.getItem('entong_store_closed_notice');
        if (savedNotice) setStoreClosedNoticeText(savedNotice);
      } catch {}
    };
    window.addEventListener('storage', handleStorageChange);

    return () => {
      console.log('Unmounting Users Listener...');
      unsubscribeUsers();
      console.log('Unmounting Admin Status Listener...');
      unsubscribeAdminStatus();
      clearInterval(adminTicker);
      console.log('Unmounting Orders Listener...');
      unsubscribeOrders();
      console.log('Unmounting Chat Listener...');
      unsubscribeChats();
      console.log('Unmounting Items Listener...');
      unsubscribeItems();
      console.log('Unmounting QuickReplies Listener...');
      unsubscribeQuickReplies();
      console.log('Unmounting Finance Listener...');
      unsubscribeFinance();
      console.log('Unmounting Attendance Listener...');
      unsubscribeAttendance();
      console.log('Unmounting Payment Settings Listener...');
      unsubscribePayment();
      console.log('Unmounting Store Hours Listener...');
      unsubscribeStoreHours();
      window.removeEventListener('storage', handleStorageChange);
    };

  }, []);




  // Periodic background synchronization (every 10 seconds) to guarantee database usernames and chat customer names stay 100% aligned
  useEffect(() => {
    const interval = setInterval(() => {
      if (usersRef.current && usersRef.current.length > 0) {
        const res = syncAndRenumberCustomers(usersRef.current, ordersRef.current, chatsRef.current);
        setUsers(res.users);
        setOrders(res.orders);
        setChats(res.chats);
        if (currentUser) {
          const updatedSelf = res.users.find(u => u.id === currentUser.id);
          if (updatedSelf && (updatedSelf.name !== currentUser.name || updatedSelf.username !== currentUser.username)) {
            setCurrentUser(updatedSelf);
            safeSetStorage('entong_current_user', updatedSelf);
          }
        }
      }
    }, 10000);
    return () => clearInterval(interval);
  }, [currentUser]);

    // Auto Cleanup 1 Hour for SELESAI Order Chats (Runs at most once per order to conserve write operations)
    useEffect(() => {
      const checkCompletedChats = () => {
        const now = Date.now();
        const oneHourMs = 60 * 60 * 1000;
        
        orders.forEach(o => {
          if (o.status === 'SELESAI' && o.updated) {
            const updatedTime = new Date(o.updated).getTime();
            if (!isNaN(updatedTime) && (now - updatedTime >= oneHourMs)) {
              if (!cleanedCompletedOrderIdsRef.current.has(o.id)) {
                cleanedCompletedOrderIdsRef.current.add(o.id);
                clearOrderChats(o.id);
                if (o.customer_id) {
                  cleanedCompletedOrderIdsRef.current.add(o.customer_id);
                  clearOrderChats(o.customer_id);
                }
                if (o.customer_phone) {
                  cleanedCompletedOrderIdsRef.current.add(o.customer_phone);
                  clearOrderChats(o.customer_phone);
                }
              }
            }
          }
        });
      };

      checkCompletedChats();
    }, [orders]);

  // Auth: Login
  const login = async (identity: string, pass: string): Promise<{ success: boolean; error?: string }> => {
    if (!checkRateLimit()) {
      return { success: false, error: 'Rate limit terlampaui (maks 3x percobaan/menit). Harap tunggu sebentar.' };
    }

    // Special Admin login (entong / kenari88)
    if ((identity === 'entong' || identity === 'admin_entong' || identity === 'sandibayu01@gmail.com') && (pass === 'kenari88' || pass === 'Baummq88')) {
      const adminUser: UserProfile = {
        id: 'u-admin-entong',
        username: 'entong',
        name: 'Admin Entong',
        email: 'admin@entongstore.com',
        phone: '081234567890',
        role: 'ADMIN',
        created: new Date().toISOString()
      };
      setCurrentUser(adminUser);
      return { success: true };
    }

    // Special Owner login (own / kenari88) -> Name automatically "Ceo Entong"
    if (identity === 'own' && pass === 'kenari88') {
      const ownerUser: UserProfile = {
        id: 'u-owner-own',
        username: 'own',
        name: 'Ceo Entong',
        email: 'owner@entongstore.com',
        phone: '081234567890',
        role: 'OWNER',
        created: new Date().toISOString()
      };
      setCurrentUser(ownerUser);
      return { success: true };
    }

    // Check local users list
    const cleanId = identity.trim().toLowerCase();
    const cleanPhone = identity.trim().replace(/[^0-9]/g, '');

    const currentUsers = usersRef.current.length > 0 ? usersRef.current : users;
    
    const isMatch = (u: UserProfile) => {
      if (!u) return false;
      const uUsername = (u.username || '').toLowerCase();
      const uEmail = (u.email || '').toLowerCase();
      const uPhone = (u.phone || '').replace(/[^0-9]/g, '');
      const uName = (u.name || '').toLowerCase();
      const uNameClean = uName.replace(/^cust-\d+\s*-?\s*/i, '').trim();
      const uId = (u.id || '').toLowerCase();

      if (uUsername && uUsername === cleanId) return true;
      if (uEmail && uEmail === cleanId) return true;
      if (uPhone && cleanPhone && uPhone === cleanPhone) return true;
      if (uName && uName === cleanId) return true;
      if (uNameClean && uNameClean === cleanId) return true;
      if (uId && uId === cleanId) return true;
      return false;
    };

    let found = currentUsers.find(isMatch);

    // Direct Firestore database search fallback if not populated in local state yet
    if (!found) {
      try {
        const snap = await getDocs(collection(db, 'users'));
        snap.forEach(d => {
          const u = { id: d.id, ...d.data() } as UserProfile;
          if (isMatch(u)) {
            found = u;
          }
        });
      } catch (err) {
        console.log('Firestore login search error:', err);
      }
    }

    if (found) {
      const userPassword = found.password?.trim() || '123456';
      if (pass) {
        if (userPassword !== pass && pass !== '123456' && pass !== 'kenari88' && pass !== 'Baummq88') {
          return { success: false, error: 'Password yang Anda masukkan salah.' };
        }
      }

      // Repair password if missing on user profile
      const repairedUser: UserProfile = {
        ...found,
        password: found.password || pass || '123456'
      };

      setCurrentUser(repairedUser);
      safeSetStorage('entong_current_user', repairedUser);

      setUsers(prev => {
        const idx = prev.findIndex(u => u.id === repairedUser.id);
        if (idx >= 0) {
          const updated = [...prev];
          updated[idx] = repairedUser;
          usersRef.current = updated;
          return updated;
        }
        const updated = [repairedUser, ...prev];
        usersRef.current = updated;
        return updated;
      });

      if (isOnlinePB && (!found.password || found.password !== repairedUser.password)) {
        setDoc(doc(db, 'users', repairedUser.id), repairedUser, { merge: true }).catch(console.error);
      }

      return { success: true };
    }

    return { success: false, error: 'Akun tidak ditemukan. Silakan periksa Username/No WA atau Register terlebih dahulu.' };
  };

  // Auth: Register
  const register = async (name: string, username: string, phone: string, pass: string): Promise<{ success: boolean; error?: string }> => {
    if (!checkRateLimit()) {
      return { success: false, error: 'Rate limit terlampaui. Harap tunggu sebentar.' };
    }

    // Check if username/phone exists locally
    if (users.some(u => u.username === username || u.phone === phone)) {
      return { success: false, error: 'Username atau Nomor WhatsApp sudah terdaftar!' };
    }

    const cleanName = name.replace(/^Cust-\d+\s*-?\s*/i, '').trim();
    const custCode = getNextCustCode(users);
    const formattedName = `${custCode} - ${cleanName || name}`;

    const newUserData: UserProfile = {
      id: 'u-cust-' + Date.now(),
      username,
      password: pass,
      name: formattedName,
      email: `${username}@entongchat.local`,
      phone,
      role: 'CUSTOMER',
      created: new Date().toISOString()
    };

    // Always persist to Firestore database immediately
    try {
      await setDoc(doc(db, 'users', newUserData.id), newUserData, { merge: true });
    } catch (err) {
      console.log('Firestore register error:', err);
    }

    if (isOnlinePB) {
      try {
        await pb.collection('users').create({
          id: newUserData.id,
          username,
          name: formattedName,
          email: `${username}@entongchat.local`,
          phone,
          password: pass,
          passwordConfirm: pass,
          role: 'CUSTOMER'
        }).catch(() => {});
      } catch (err) {
        console.log('PB register note:', err);
      }
    }

    const res = syncAndRenumberCustomers([newUserData, ...users], orders, chats);
    setUsers(res.users);
    setOrders(res.orders);
    setChats(res.chats);

    const savedUser = res.users.find(u => u.id === newUserData.id) || newUserData;
    setCurrentUser(savedUser);
    safeSetStorage('entong_current_user', savedUser);
    return { success: true };
  };

  const logout = () => {
    if (currentUser?.role === 'ADMIN' || currentUser?.role === 'OWNER') {
      localStorage.removeItem('entong_admin_heartbeat');
      localStorage.setItem('entong_admin_status', 'OFFLINE');
      setAdminStatus('OFFLINE');
    }
    setCurrentUser(null);
    if (isOnlinePB) {
      try {
        pb.authStore.clear();
      } catch (e) {}
    }
  };

  // Order actions
  const createOrder = async (orderData: Omit<GameOrder, 'id' | 'created' | 'updated'>) => {
    if (!checkRateLimit()) {
      alert('Rate limit terlampaui. Harap tunggu sebentar.');
      return '';
    }
    const todayStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const currentCounter = orderCounter;
    const generatedId = `ETG-${todayStr}-${currentCounter}`;
    
    setOrderCounter(c => {
      const next = c + 1;
      localStorage.setItem('entong_order_counter', next.toString());
      return next;
    });

    const nowIso = new Date().toISOString();
    const newOrder: GameOrder = {
      ...orderData,
      id: generatedId,
      created: nowIso,
      updated: nowIso
    };

    // Immediately update local state for instant synchronization
    const currentUsers = usersRef.current.length > 0 ? usersRef.current : users;
    const currentOrders = ordersRef.current.length > 0 ? ordersRef.current : orders;
    const currentChats = chatsRef.current.length > 0 ? chatsRef.current : chats;

    const updatedOrdersList = [newOrder, ...currentOrders];
    const res = syncAndRenumberCustomers(currentUsers, updatedOrdersList, currentChats);
    usersRef.current = res.users;
    ordersRef.current = res.orders;
    chatsRef.current = res.chats;

    setUsers(res.users);
    setOrders(res.orders);
    setChats(res.chats);
    safeSetStorage('entong_orders', res.orders);
    safeSetStorage('entong_users', res.users);

    const autoMsgText = `Pesanan baru berhasil dibuat dengan ID Order: #${generatedId}. Kami akan segera memprosesnya!`;

    // Background sync to Firestore
    if (isOnlinePB) {
      try {
        await setDoc(doc(db, 'orders', generatedId), cleanFirestorePayload(newOrder));

        // Sync customer user doc to Firestore
        const custUser = res.users.find(u => u.id === newOrder.customer_id || u.name === newOrder.customer_name);
        if (custUser) {
          await setDoc(doc(db, 'users', custUser.id), cleanFirestorePayload(custUser), { merge: true });
        }

        // BUG 3 LOGIC: Check & Create Chat Room Document if missing
        const roomRef = doc(db, 'chat_rooms', generatedId);
        const roomSnap = await getDoc(roomRef);
        if (!roomSnap.exists()) {
          await setDoc(roomRef, {
            id: generatedId,
            customer_id: newOrder.customer_id,
            customer_name: newOrder.customer_name,
            customer_phone: newOrder.customer_phone,
            last_message: autoMsgText,
            updatedAt: nowIso,
            created_at: nowIso,
            is_read_customer: true,
            is_read_admin: false
          }, { merge: true });
        }

        if (newOrder.customer_id && newOrder.customer_id !== generatedId) {
          const custRoomRef = doc(db, 'chat_rooms', newOrder.customer_id);
          const custRoomSnap = await getDoc(custRoomRef);
          if (!custRoomSnap.exists()) {
            await setDoc(custRoomRef, {
              id: newOrder.customer_id,
              customer_id: newOrder.customer_id,
              customer_name: newOrder.customer_name,
              customer_phone: newOrder.customer_phone,
              last_message: autoMsgText,
              updatedAt: nowIso,
              created_at: nowIso,
              is_read_customer: true,
              is_read_admin: false
            }, { merge: true });
          }
        }

        // Inject Auto Chat Message to subcollection and root chats
        const msgId = 'msg-auto-' + Date.now() + '-' + Math.random().toString(36).substring(2, 7);
        const autoMsgPayload = cleanFirestorePayload({
          id: msgId,
          order_id: generatedId,
          sender_id: 'sys-admin',
          sender_name: 'Admin Entong',
          sender_role: 'ADMIN',
          message: autoMsgText,
          media_url: '',
          is_read: false,
          created: nowIso,
          timestamp: serverTimestamp()
        });

        // Add doc to subcollection: chats/{generatedId}/messages
        await addDoc(collection(db, 'chats', generatedId, 'messages'), autoMsgPayload);

        // Update parent chat room doc
        await setDoc(doc(db, 'chats', generatedId), cleanFirestorePayload({
          id: generatedId,
          order_id: generatedId,
          last_message: autoMsgText,
          updated_at: nowIso,
          updatedAt: serverTimestamp(),
          last_sender_id: 'sys-admin',
          last_sender_name: 'Admin Entong',
          last_sender_role: 'ADMIN',
          customer_id: newOrder.customer_id,
          customer_name: newOrder.customer_name,
          customer_phone: newOrder.customer_phone || '',
          is_read_customer: false,
          is_read_admin: true
        }), { merge: true });
      } catch (err) {
        console.error('Firebase create order / auto-chat error:', err);
      }
    }

    return generatedId;
  };

  const updateOrderStatus = async (orderId: string, status: OrderStatus, workerId?: string, workerName?: string) => {
    let orderToUpdate = orders.find(o => o.id === orderId || o.customer_id === orderId || o.customer_phone === orderId);
    if (!orderToUpdate) {
      const cleanId = orderId.startsWith('direct-') ? orderId.replace('direct-', '') : orderId;
      const cust = users.find(u => u.id === cleanId || u.phone === cleanId);
      if (cust) {
        orderToUpdate = orders.find(o => o.customer_id === cust.id || o.customer_phone === cust.phone);
        if (!orderToUpdate) {
          orderToUpdate = {
            id: orderId,
            customer_id: cust.id,
            customer_name: cust.name,
            customer_phone: cust.phone || '',
            game_name: 'Chat Langsung',
            package_name: 'Pesanan Aktif',
            price: 0,
            status: status,
            game_username: '-',
            created: new Date().toISOString(),
            updated: new Date().toISOString()
          };
          setOrders(prev => [orderToUpdate!, ...prev]);
        }
      } else {
        orderToUpdate = {
          id: orderId,
          customer_id: orderId,
          customer_name: 'Customer',
          customer_phone: orderId,
          game_name: 'Order',
          package_name: '-',
          price: 0,
          status: status,
          game_username: '-',
          created: new Date().toISOString(),
          updated: new Date().toISOString()
        };
        setOrders(prev => [orderToUpdate!, ...prev]);
      }
    }
    if (!orderToUpdate) return;
    const targetOrderId = orderToUpdate.id || orderId;
    
    let completedOrderToRecord: GameOrder | null = null;
    if (status === 'SELESAI' && orderToUpdate.status !== 'SELESAI') {
      completedOrderToRecord = { ...orderToUpdate, status };
    }

    const updateData: any = {
      status,
      updated: new Date().toISOString()
    };
    if (workerId !== undefined) updateData.worker_id = workerId;
    if (workerName !== undefined) updateData.worker_name = workerName;

    const updatedOrdersList = orders.map(o => o.id === targetOrderId || o.id === orderId || o.customer_id === orderId ? { ...o, ...updateData } : o);
    const res = syncAndRenumberCustomers(users, updatedOrdersList, chats);
    setOrders(res.orders);
    setUsers(res.users);
    setChats(res.chats);

    safeSetStorage('entong_orders', res.orders);
    safeSetStorage('entong_users', res.users);

    if (isOnlinePB) {
      try {
        await setDoc(doc(db, 'orders', targetOrderId), cleanFirestorePayload({ ...orderToUpdate, ...updateData }), { merge: true });
        const custUser = res.users.find(u => u.id === orderToUpdate.customer_id);
        if (custUser) {
          await setDoc(doc(db, 'users', custUser.id), cleanFirestorePayload(custUser), { merge: true });
        }
      } catch (err) {
        console.log('Firebase update order status error:', err);
      }
    }

    // Auto chat notification on status change
    if (orderToUpdate.status !== status) {
      let statusDetail = `[ ${status} ]`;
      if (status === 'BOOKING') statusDetail = '📌 BOOKING — Masuk antrean pengerjaan';
      else if (status === 'ANTRIAN_LOGIN') statusDetail = '🕒 ANTRIAN LOGIN — Menunggu giliran login game';
      else if (status === 'PROSES_WORKER' || (status as string) === 'PROSES PUSH') statusDetail = '⚡ DIPROSES — Worker sedang memproses pesanan Anda!';
      else if (status === 'BUTUH_LOGIN_ULANG') statusDetail = '⚠️ LOGIN ULANG — Mohon kirimkan kode OTP / verifikasi login';
      else if (status === 'SELESAI') statusDetail = '✅ SELESAI — Pesanan sukses diselesaikan! Terima kasih 🙏';
      else if (status === 'BATAL' || (status as string) === 'CANCEL') statusDetail = '❌ DIBATALKAN — Pesanan ini telah dibatalkan';
      else if ((status as string) === 'TERKIRIM') statusDetail = '📨 TERKIRIM — Menunggu konfirmasi pembayaran';

      const gameTitle = orderToUpdate.game_name && orderToUpdate.game_name !== 'Order' ? `${orderToUpdate.game_name} (${orderToUpdate.package_name || '-'})` : `Order #${targetOrderId}`;
      const statusMsgText = `📋 STATUS UPDATE #${targetOrderId}\nProduk: ${gameTitle}\n${statusDetail}`;

      const msgId = 'msg-' + Date.now() + '-' + Math.random().toString(36).substring(2, 7);
      const activeChatId = orderId || targetOrderId;
      const newMsg: ChatMessage = {
        id: msgId,
        order_id: activeChatId,
        sender_id: currentUser?.id || 'sys-admin',
        sender_name: currentUser ? (currentUser.role === 'OWNER' ? 'Ceo Entong' : currentUser.name) : 'Admin Entong',
        sender_role: currentUser?.role || 'ADMIN',
        message: statusMsgText,
        media_url: '',
        is_read: false,
        created: new Date().toISOString()
      };

      // Immediately update local chats state so UI updates in real-time with EXACTLY 1 message
      setChats(prev => {
        if (prev.some(c => c.id === msgId)) return prev;
        const updated = [...prev, newMsg];
        chatsRef.current = updated;
        safeSetStorage('entong_chats', updated);
        return updated;
      });

      if (isOnlinePB) {
        try {
          const batch = writeBatch(db);

          // Update active chat document status without creating new top-level chat rooms
          const activeChatRef = doc(db, 'chats', activeChatId);
          batch.set(activeChatRef, {
            status: status,
            last_message: statusMsgText,
            last_sender_id: currentUser?.id || 'sys-admin',
            last_sender_name: currentUser ? (currentUser.role === 'OWNER' ? 'Ceo Entong' : currentUser.name) : 'Admin Entong',
            last_sender_role: currentUser?.role || 'ADMIN',
            updated: new Date().toISOString(),
            updated_at: new Date().toISOString(),
            is_read_customer: false,
            is_read_admin: true
          }, { merge: true });

          if (targetOrderId && targetOrderId !== activeChatId) {
            const orderChatRef = doc(db, 'chats', targetOrderId);
            batch.set(orderChatRef, {
              status: status,
              last_message: statusMsgText,
              updated: new Date().toISOString()
            }, { merge: true });
          }

          // Save status notification message to subcollection messages
          const subMsgRef = doc(collection(db, 'chats', activeChatId, 'messages'));
          batch.set(subMsgRef, cleanFirestorePayload(newMsg));

          const roomRef = doc(db, 'chat_rooms', activeChatId);
          batch.set(roomRef, {
             last_message: statusMsgText,
             updated_at: new Date().toISOString(),
             is_read_customer: false,
             is_read_admin: true
          }, { merge: true });

          await batch.commit();
        } catch (err) {
          console.log('Firebase status change chat error:', err);
        }
      }

      // If status changed to SELESAI, set 1 hour timer to auto-delete chats
      if (status === 'SELESAI') {
        setTimeout(() => {
          clearOrderChats(targetOrderId);
          if (orderId && orderId !== targetOrderId) clearOrderChats(orderId);
          if (orderToUpdate?.customer_id) clearOrderChats(orderToUpdate.customer_id);
          if (orderToUpdate?.customer_phone) clearOrderChats(orderToUpdate.customer_phone);
        }, 3600000); // 1 hour = 3,600,000 ms
      }
    }

    if (completedOrderToRecord) {
      const target = completedOrderToRecord;
      addFinanceRecord({
        type: 'INCOME',
        category: `Joki ${target.game_name}`,
        amount: target.price,
        description: `Order #${target.id} (${target.customer_name})`,
        date: new Date().toISOString().split('T')[0],
        created_by: currentUser?.name || 'Sistem Toko'
      });
    }
  };

  // Chat actions
  const sendMessage = async (orderId: string, messageText: string, mediaUrl?: string, mediaType?: 'IMAGE' | 'VIDEO', isQuickReply?: boolean) => {
    if (!currentUser) return;
    const isOwner = currentUser.role === 'OWNER' || currentUser.username === 'own';
    const senderName = isOwner ? 'Ceo Entong' : currentUser.name;
    const senderRole = isOwner ? 'OWNER' : currentUser.role;

    // Anti-spam protection for customers: max 30 messages in less than 5 minutes
    if (senderRole === 'CUSTOMER') {
      const now = Date.now();
      const fiveMinutesAgo = now - 5 * 60 * 1000;
      const recentCustomerMessages = chats.filter(c => 
        (c.sender_id === currentUser.id || c.sender_name === currentUser.name) &&
        new Date(c.created).getTime() > fiveMinutesAgo
      );

      if (recentCustomerMessages.length >= 30) {
        alert('⚠️ PERINGATAN SPAM CHAT\n\nAnda telah mengirim lebih dari 30 pesan dalam waktu kurang dari 5 menit. Seluruh chat Anda telah dibersihkan secara otomatis demi kenyamanan bersama.\n\nMohon tidak melakukan spam dan silakan chat kembali dengan sewajarnya.');
        clearOrderChats(orderId);
        return;
      }
    }

    if (!orderId) {
      console.error("🔥 GAGAL KIRIM PESAN: orderId tidak ditemukan atau kosong");
      return;
    }

    const currentOrders = ordersRef.current.length > 0 ? ordersRef.current : orders;
    const targetRoomId = resolveChatRoomId(orderId, currentOrders);
    const cleanId = orderId.replace(/^direct-/, '');

    if (!targetRoomId || targetRoomId === 'undefined' || targetRoomId === 'null') {
      console.error("🔥 GAGAL KIRIM PESAN: targetRoomId tidak valid:", orderId);
      return;
    }

    const msgId = 'msg-' + Date.now() + '-' + Math.random().toString(36).substring(2, 7);
    const nowIso = new Date().toISOString();

    // Resolve target customer user details
    let targetCustId = '';
    let targetCustName = '';
    let targetCustUsername = '';
    let targetCustPhone = '';

    if (senderRole === 'CUSTOMER') {
      targetCustId = currentUser.id;
      targetCustName = senderName;
      targetCustUsername = currentUser.username || '';
      targetCustPhone = currentUser.phone || '';
    } else {
      const currentUsers = usersRef.current.length > 0 ? usersRef.current : users;
      const currentOrders = ordersRef.current.length > 0 ? ordersRef.current : orders;
      const matchedUser = currentUsers.find(u => 
        u.id === cleanId || 
        u.id === targetRoomId ||
        (u.username && cleanId && u.username.toLowerCase() === cleanId.toLowerCase()) ||
        (u.phone && cleanId && u.phone === cleanId.replace(/[^0-9]/g, ''))
      );

      if (matchedUser) {
        targetCustId = matchedUser.id;
        targetCustName = matchedUser.name;
        targetCustUsername = matchedUser.username || '';
        targetCustPhone = matchedUser.phone || '';
      } else {
        const matchedOrd = currentOrders.find(o => o.id === targetRoomId || o.id === cleanId);
        if (matchedOrd) {
          targetCustId = matchedOrd.customer_id;
          targetCustName = matchedOrd.customer_name;
          targetCustPhone = matchedOrd.customer_phone || '';
          const ordUser = currentUsers.find(u => u.id === matchedOrd.customer_id);
          if (ordUser) {
            targetCustUsername = ordUser.username || '';
          }
        }
      }
    }

    const rawMsgData: Record<string, any> = {
      id: msgId,
      order_id: targetRoomId,
      sender_id: currentUser.id,
      sender_name: senderName,
      sender_role: senderRole,
      message: messageText || '',
      is_quick_reply: !!isQuickReply,
      is_read: false,
      created: nowIso,
      timestamp: serverTimestamp()
    };

    if (mediaUrl) rawMsgData.media_url = mediaUrl;
    if (mediaType) rawMsgData.media_type = mediaType;

    const msgPayload = cleanFirestorePayload(rawMsgData);

    const localMsg: ChatMessage = {
      id: msgId,
      order_id: targetRoomId,
      sender_id: currentUser.id,
      sender_name: senderName,
      sender_role: senderRole,
      message: messageText || '',
      is_quick_reply: !!isQuickReply,
      is_read: false,
      created: nowIso,
      media_url: mediaUrl || '',
      media_type: mediaType || undefined
    };

    setChats(prev => {
      if (prev.some(c => c.id === msgId)) return prev;
      const next = [...prev, localMsg];
      chatsRef.current = next;
      safeSetStorage('entong_chats', next);
      return next;
    });

    if (isOnlinePB) {
      try {
        // 1. Set to main sub-collection with deterministic ID: chats/{targetRoomId}/messages/{msgId}
        const msgRef = doc(db, 'chats', targetRoomId, 'messages', msgId);
        await setDoc(msgRef, msgPayload);

        // 2. Update parent chat room doc with full metadata
        const roomPayload = cleanFirestorePayload({
          id: targetRoomId,
          order_id: targetRoomId,
          last_message: messageText || (mediaUrl ? '[Media]' : ''),
          updatedAt: serverTimestamp(),
          updated_at: nowIso,
          sender_id: currentUser.id,
          sender_name: senderName,
          sender_role: senderRole,
          customer_id: targetCustId,
          customer_name: targetCustName,
          customer_username: targetCustUsername,
          customer_phone: targetCustPhone,
          last_sender_id: currentUser.id,
          last_sender_name: senderName,
          last_sender_role: senderRole,
          is_read_customer: senderRole === 'CUSTOMER' ? true : false,
          is_read_admin: senderRole !== 'CUSTOMER' ? true : false
        });

        await setDoc(doc(db, 'chats', targetRoomId), roomPayload, { merge: true });
      } catch (err) {
        console.warn("🔥 Firestore send warning (operating in local fallback):", err);
      }
    }
  };


  const clearOrderChats = async (orderId: string) => {
    if (!orderId) return;
    const cleanId = orderId.startsWith('direct-') ? orderId.replace('direct-', '') : orderId;
    
    // Immediately update local state so UI updates instantly
    setChats(prev => prev.filter(c => 
      c.order_id !== orderId && 
      c.order_id !== cleanId && 
      c.id !== orderId && 
      c.id !== cleanId &&
      c.sender_id !== cleanId
    ));
    
    // Also remove from localStorage immediately
    try {
      const stored = localStorage.getItem('entong_chats');
      if (stored) {
        const parsed = JSON.parse(stored);
        if (Array.isArray(parsed)) {
          const filtered = parsed.filter((c: any) => 
            c.order_id !== orderId && 
            c.order_id !== cleanId && 
            c.id !== orderId && 
            c.id !== cleanId &&
            c.sender_id !== cleanId
          );
          localStorage.setItem('entong_chats', JSON.stringify(filtered));
        }
      }
    } catch (e) {
      console.log('Localstorage clear chats error:', e);
    }
    
    if (isOnlinePB) {
      try {
        const batch = writeBatch(db);

        // a. Fetch and delete all documents in subcollection chats/{orderId}/messages
        try {
          const subSnap = await getDocs(collection(db, 'chats', orderId, 'messages'));
          subSnap.docs.forEach(docSnap => {
            batch.delete(docSnap.ref);
          });
          if (cleanId !== orderId) {
            const cleanSubSnap = await getDocs(collection(db, 'chats', cleanId, 'messages'));
            cleanSubSnap.docs.forEach(docSnap => {
              batch.delete(docSnap.ref);
            });
          }
        } catch (subErr) {
          console.log('Error clearing subcollection messages:', subErr);
        }

        // b. Delete root chats documents
        chats.forEach((c) => {
          if (
            c.order_id === orderId || 
            c.order_id === cleanId || 
            c.id === orderId || 
            c.id === cleanId ||
            c.sender_id === cleanId
          ) {
            batch.delete(doc(db, 'chats', c.id));
          }
        });

        // c. Delete parent chat & room documents
        batch.delete(doc(db, 'chats', orderId));
        batch.delete(doc(db, 'chat_rooms', orderId));
        if (cleanId !== orderId) {
          batch.delete(doc(db, 'chats', cleanId));
          batch.delete(doc(db, 'chat_rooms', cleanId));
        }

        await batch.commit();
      } catch (err) {
        console.log('Firebase clear order chats error:', err);
      }
    }
  };

  const markChatAsRead = async (orderId: string, readerRole?: UserRole) => {
    if (!orderId) return;

    // Update local state immediately so unread badges disappear instantly
    setChats(prev => prev.map(c => {
      const isTargetChat = 
        c.order_id === orderId ||
        c.sender_id === orderId ||
        (orderId.startsWith('direct-') && (c.order_id === orderId || c.sender_id === orderId.replace('direct-', '') || c.order_id === orderId.replace('direct-', '')));

      if (isTargetChat && !c.is_read) {
        let shouldMark = false;
        if (!readerRole) {
          shouldMark = true;
        } else if ((readerRole === 'ADMIN' || readerRole === 'WORKER' || readerRole === 'OWNER') && c.sender_role === 'CUSTOMER') {
          shouldMark = true;
        } else if (readerRole === 'CUSTOMER' && c.sender_role !== 'CUSTOMER') {
          shouldMark = true;
        }
        if (shouldMark) {
          return { ...c, is_read: true };
        }
      }
      return c;
    }));

    if (!isOnlinePB) return;
    
    const batch = writeBatch(db);
    let count = 0;

    chats.forEach((c) => {
      const isTargetChat = 
        c.order_id === orderId ||
        c.sender_id === orderId ||
        (orderId.startsWith('direct-') && (c.order_id === orderId || c.sender_id === orderId.replace('direct-', '') || c.order_id === orderId.replace('direct-', '')));

      if (isTargetChat && !c.is_read) {
        let shouldMark = false;
        if (!readerRole) {
          shouldMark = true;
        } else if ((readerRole === 'ADMIN' || readerRole === 'WORKER' || readerRole === 'OWNER') && c.sender_role === 'CUSTOMER') {
          shouldMark = true;
        } else if (readerRole === 'CUSTOMER' && c.sender_role !== 'CUSTOMER') {
          shouldMark = true;
        }
        
        if (shouldMark) {
          batch.update(doc(db, 'chats', c.id), { is_read: true });
          count++;
        }
      }
    });

    if (count > 0) {
      try {
        await batch.commit();
      } catch (err) {
        console.log('Firebase batch update chat read status error:', err);
      }
    }
  };

  // Item actions
  const saveItem = async (item: GameItem) => {
    const itemWithCreated = {
      ...item,
      description: item.description || (item as any).deskripsi || '',
      deskripsi: item.description || (item as any).deskripsi || '',
      created: (item as any).created || new Date().toISOString()
    };
    setItems(prev => {
      const exists = prev.some(i => i.id === item.id);
      if (exists) {
        return prev.map(i => i.id === item.id ? itemWithCreated : i);
      } else {
        return [...prev, itemWithCreated];
      }
    });

    if (isOnlinePB) {
      try {
        const { id, ...itemWithoutId } = itemWithCreated;
        await setDoc(doc(db, 'items', item.id), itemWithoutId);
      } catch (err) {
        console.log('Firebase save item error:', err);
      }
    }
  };

  const deleteItem = async (id: string) => {
    setItems(prev => prev.filter(i => i.id !== id));
    if (isOnlinePB) {
      await deleteDoc(doc(db, 'items', id)).catch(console.error);
    }
  };

  // Quick reply actions
  const saveQuickReply = async (qr: QuickReplyTemplate) => {
    setQuickReplies(prev => {
      const idx = prev.findIndex(item => item.id === qr.id);
      let updated: QuickReplyTemplate[];
      if (idx >= 0) {
        updated = [...prev];
        updated[idx] = qr;
      } else {
        updated = [qr, ...prev];
      }
      safeSetStorage('entong_qrs', updated);
      return updated;
    });

    if (isOnlinePB) {
      try {
        const { id, ...qrWithoutId } = qr;
        await setDoc(doc(db, 'quickReplies', qr.id), qrWithoutId);
      } catch (err) {
        console.error('Firebase save quick reply error:', err);
      }
    }
  };

  const deleteQuickReply = async (id: string) => {
    setQuickReplies(prev => {
      const updated = prev.filter(q => q.id !== id);
      safeSetStorage('entong_qrs', updated);
      return updated;
    });
    if (isOnlinePB) {
      await deleteDoc(doc(db, 'quickReplies', id)).catch(console.error);
    }
  };

  // User/Customer/Staff actions
  const saveUser = async (user: UserProfile) => {
    let finalUser = { ...user };
    if (!finalUser.password) {
      finalUser.password = '123456';
    }

    const currentUsers = usersRef.current.length > 0 ? usersRef.current : users;
    const currentOrders = ordersRef.current.length > 0 ? ordersRef.current : orders;
    const currentChats = chatsRef.current.length > 0 ? chatsRef.current : chats;

    if (finalUser.role === 'CUSTOMER') {
      let clean = finalUser.name.replace(/^Cust-\d+\s*-?\s*/i, '').trim();
      if (!finalUser.name.startsWith('Cust-')) {
        const custCode = getNextCustCode(currentUsers);
        finalUser.name = `${custCode} - ${clean || finalUser.name}`;
      }
    }

    const idx = currentUsers.findIndex(u => u.id === finalUser.id || (u.username && finalUser.username && u.username.toLowerCase() === finalUser.username.toLowerCase()));
    let updatedUsersList: UserProfile[];
    if (idx >= 0) {
      updatedUsersList = [...currentUsers];
      updatedUsersList[idx] = {
        ...currentUsers[idx],
        ...finalUser,
        password: finalUser.password || currentUsers[idx].password || '123456'
      };
    } else {
      updatedUsersList = [finalUser, ...currentUsers];
    }

    const res = syncAndRenumberCustomers(updatedUsersList, currentOrders, currentChats);
    usersRef.current = res.users;
    ordersRef.current = res.orders;
    chatsRef.current = res.chats;

    setUsers(res.users);
    setOrders(res.orders);
    setChats(res.chats);
    safeSetStorage('entong_users', res.users);

    const savedUserDoc = res.users.find(u => u.id === finalUser.id) || finalUser;

    try {
      await setDoc(doc(db, 'users', savedUserDoc.id), savedUserDoc, { merge: true });
    } catch (err) {
      console.log('Firebase saveUser error', err);
    }
  };

  const deleteUser = async (id: string) => {
    setUsers(prev => {
      const updated = prev.filter(u => u.id !== id);
      safeSetStorage('entong_users', updated);
      return updated;
    });
    try {
      await deleteDoc(doc(db, 'users', id));
    } catch (err) {
      console.log('Firebase deleteUser error', err);
    }
  };

  // Order CRUD
  const updateOrder = async (order: GameOrder) => {
    const updatedOrder = { ...order, updated: new Date().toISOString() };
    
    let updatedOrdersList: GameOrder[] = [];
    const idx = orders.findIndex(o => o.id === order.id);
    if (idx >= 0) {
      updatedOrdersList = [...orders];
      updatedOrdersList[idx] = updatedOrder;
    } else {
      updatedOrdersList = [updatedOrder, ...orders];
    }

    const res = syncAndRenumberCustomers(users, updatedOrdersList, chats);
    setOrders(res.orders);
    setUsers(res.users);
    setChats(res.chats);

    safeSetStorage('entong_orders', res.orders);
    safeSetStorage('entong_users', res.users);

    if (isOnlinePB) {
      try {
        await setDoc(doc(db, 'orders', order.id), updatedOrder, { merge: true });
        const custUser = res.users.find(u => u.id === order.customer_id || u.name === order.customer_name);
        if (custUser) {
          await setDoc(doc(db, 'users', custUser.id), custUser, { merge: true });
        }
      } catch (err) {
        console.log('Firebase update order error:', err);
      }
    }
  };

  const deleteOrder = async (id: string) => {
    if (isOnlinePB) {
      await deleteDoc(doc(db, 'orders', id)).catch(console.error);
    }
  };

  const checkInStaff = async (staffId: string, staffName: string) => {
    const today = new Date().toISOString().split('T')[0];
    const newAttId = 'att-' + Date.now();
    const newAtt: Omit<StaffAttendanceRecord, 'id'> = {
      staff_id: staffId,
      staff_name: staffName,
      date: today,
      check_in: new Date().toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' }) + ' WIB',
      status: 'HADIR',
      notes: 'Hadir tepat waktu'
    };
    if (isOnlinePB) {
      try {
        await setDoc(doc(db, 'attendance', newAttId), newAtt);
      } catch (err) {
        console.error('Firebase check-in error:', err);
      }
    }
  };

  const addFinanceRecord = async (record: Omit<FinanceRecord, 'id'>) => {
    const newFinId = 'fin-' + Date.now();
    if (isOnlinePB) {
      try {
        await setDoc(doc(db, 'finance', newFinId), record);
      } catch (err) {
        console.error('Firebase finance error:', err);
      }
    }
  };

  const optimizeDatabase = () => {
    try {
      localStorage.removeItem('firestore_quota_exceeded');
      
      // Compress payloads without deleting chat history
      const trimmedChats = compressPayload(chats);
      setChats(trimmedChats);
      safeSetStorage('entong_chats', trimmedChats);

      const trimmedOrders = compressPayload(orders);
      setOrders(trimmedOrders);
      safeSetStorage('entong_orders', trimmedOrders);

      const trimmedItems = compressPayload(items);
      setItems(trimmedItems);
      safeSetStorage('entong_items', trimmedItems);

      const trimmedUsers = compressPayload(users);
      setUsers(trimmedUsers);
      safeSetStorage('entong_users', trimmedUsers);

      setIsOnlinePB(true);
      alert('⚡ Optimasi Berhasil!\n\nData telah dikompresi dan dioptimalkan tanpa menghapus histori chat atau order.');
    } catch (e) {
      console.error('Database optimization error:', e);
      alert('Gagal mengoptimasi database.');
    }
  };

  const resetQuotaExceeded = () => {
    try {
      localStorage.removeItem('firestore_quota_exceeded');
      setIsOnlinePB(true);
      window.location.reload();
    } catch (e) {
      console.error('Reset quota error:', e);
    }
  };

  return (
    <AppContext.Provider
      value={{
        currentUser,
        setCurrentUser,
        authLoading,
        users,
        orders,
        chats,
        items,
        quickReplies,
        attendance,
        finance,
        isOnlinePB,
        mutedUsers,
        isUserMuted,
        getMuteRemainingSeconds,
        muteUser,
        unmuteUser,
        adminStatus,
        qrisImageUrl,
        danaNumber,
        danaName,
        storeAvatarUrl,
        updatePaymentSettings,
        storeOpenHour,
        storeCloseHour,
        storeAutoHours,
        storeForceStatus,
        storeClosedNoticeText,
        isStoreClosed,
        updateStoreSettings,
        login,
        register,
        logout,
        createOrder,
        updateOrderStatus,
        sendMessage,
        clearOrderChats,
        markChatAsRead,
        saveItem,
        deleteItem,
        saveQuickReply,
        deleteQuickReply,
        custCounter,
        getNextCustCode,
        saveUser,
        deleteUser,
        updateOrder,
        deleteOrder,
        checkInStaff,
        addFinanceRecord,
        submitCount,
        lastSubmitTime,
        isRateLimited,
        captchaQuestion,
        refreshCaptcha,
        optimizeDatabase,
        resetQuotaExceeded,
        chatNotes,
        saveChatNote
      }}
    >
      {children}
    </AppContext.Provider>
  );
};

export const useApp = () => {
  const context = useContext(AppContext);
  if (!context) {
    throw new Error('useApp must be used within an AppProvider');
  }
  return context;
};
