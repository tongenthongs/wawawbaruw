import React, { useState, useEffect, useRef, useMemo } from 'react';
import { useApp } from '../../context/AppContext';
import { GameOrder, OrderStatus, GameItem, ChatMessage, resolveChatRoomId } from '../../types';
import { collection, query, orderBy, onSnapshot, limit, where, getDocs } from 'firebase/firestore';
import { db } from '../../lib/firebase';
import { 
  LogOut, ShoppingBag, MessageSquare, Clock, CheckCircle2, AlertCircle, 
  Send, Plus, Gamepad2, ArrowRight, Copy, Check, ShoppingCart, Trash2,
  QrCode, CreditCard, Upload, Eye, X, RefreshCw, FileText, Paperclip, Video, Image, Bell, User
} from 'lucide-react';
import { compressImage, compressVideo } from '../../lib/mediaUtils';

interface CartEntry {
  item: GameItem;
  qty: number;
}

const compressImageFile = (file: File): Promise<string> => {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = (e) => {
      const img = new window.Image();
      img.onload = () => {
        const canvas = document.createElement('canvas');
        let width = img.width;
        let height = img.height;
        const maxDim = 600;
        if (width > maxDim || height > maxDim) {
          if (width > height) {
            height = Math.round((height * maxDim) / width);
            width = maxDim;
          } else {
            width = Math.round((width * maxDim) / height);
            height = maxDim;
          }
        }
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.drawImage(img, 0, 0, width, height);
          resolve(canvas.toDataURL('image/jpeg', 0.6));
        } else {
          resolve(e.target?.result as string);
        }
      };
      img.onerror = () => resolve(e.target?.result as string);
      img.src = e.target?.result as string;
    };
    reader.readAsDataURL(file);
  });
};

const renderMessageText = (text: string) => {
  if (!text) return null;
  const urlRegex = /(https?:\/\/[^\s]+)/g;
  const tokens = text.split(urlRegex);
  return tokens.map((token, idx) => {
    if (token.match(urlRegex)) {
      return (
        <a
          key={idx}
          href={token}
          target="_blank"
          rel="noopener noreferrer"
          className="text-cyan-300 underline hover:text-cyan-200 break-all font-medium inline-flex items-center gap-1"
          onClick={(e) => e.stopPropagation()}
        >
          {token}
        </a>
      );
    }
    return <span key={idx}>{token}</span>;
  });
};

export const CustomerPortal: React.FC = () => {
  const { 
    currentUser, logout, orders, items, createOrder, chats, sendMessage, markChatAsRead,
    adminStatus, qrisImageUrl, danaNumber, danaName, storeAvatarUrl,
    isUserMuted, getMuteRemainingSeconds, muteUser,
    isStoreClosed, storeClosedNoticeText, storeOpenHour
  } = useApp();
  
  const customerKey = currentUser?.id || currentUser?.phone || 'customer-session';
  const isMutedCurrently = isUserMuted(customerKey);

  // Anti-spam state
  const [recentSentTimestamps, setRecentSentTimestamps] = useState<number[]>([]);
  const [showSpamWarning, setShowSpamWarning] = useState<boolean>(false);
  const [muteCountdown, setMuteCountdown] = useState<number>(0);

  // Live countdown timer when muted
  useEffect(() => {
    if (isMutedCurrently) {
      setMuteCountdown(getMuteRemainingSeconds(customerKey));
      const interval = setInterval(() => {
        const rem = getMuteRemainingSeconds(customerKey);
        setMuteCountdown(rem);
        if (rem <= 0) clearInterval(interval);
      }, 1000);
      return () => clearInterval(interval);
    } else {
      setMuteCountdown(0);
    }
  }, [isMutedCurrently, customerKey, getMuteRemainingSeconds]);

  const formatCountdown = (seconds: number): string => {
    if (seconds <= 0) return '0s';
    const m = Math.floor(seconds / 60);
    const s = seconds % 60;
    if (m > 0) return `${m}m ${s}s`;
    return `${s}s`;
  };
  
  const [activeTab, setActiveTab] = useState<'tracking' | 'catalog' | 'chat' | 'profile'>('tracking');
  const [selectedOrderForChat, setSelectedOrderForChat] = useState<GameOrder | null>(() => {
    const savedId = currentUser?.id ? localStorage.getItem(`entong_active_customer_chat_id_${currentUser.id}`) : null;
    return {
      id: savedId || ('direct-' + (currentUser?.id || 'guest')),
      customer_id: currentUser?.id || '',
      customer_name: currentUser?.name || 'Customer',
      customer_phone: currentUser?.phone || '',
      game_name: 'Entong Chat Admin',
      package_name: 'Chat Langsung Tanpa Order',
      price: 0,
      status: 'PROSES_WORKER',
      created: new Date().toISOString()
    } as GameOrder;
  });

  // Pilar 2: Session persistence & active room resolution on refresh
  useEffect(() => {
    if (!currentUser?.id) return;

    // Save active chat room ID whenever it changes
    if (selectedOrderForChat?.id) {
      localStorage.setItem(`entong_active_customer_chat_id_${currentUser.id}`, selectedOrderForChat.id);
    }

    // Direct query to chats collection for existing customer room if default direct id is used
    if (selectedOrderForChat?.id?.startsWith('direct-')) {
      const qRoom = query(collection(db, 'chats'), where('customerId', '==', currentUser.id), limit(1));
      getDocs(qRoom).then(snap => {
        if (!snap.empty) {
          const roomDoc = snap.docs[0];
          const roomData = roomDoc.data();
          setSelectedOrderForChat({
            id: roomDoc.id,
            customer_id: currentUser.id,
            customer_name: currentUser.name || roomData.customer_name || 'Customer',
            customer_phone: currentUser.phone || roomData.customer_phone || '',
            game_name: roomData.game_name || 'Entong Chat Admin',
            package_name: roomData.package_name || 'Chat Langsung',
            price: roomData.price || 0,
            status: roomData.status || 'PROSES_WORKER',
            created: roomData.created || new Date().toISOString()
          } as GameOrder);
        }
      }).catch(err => {
        console.warn("Could not resolve customer room on mount:", err);
      });
    }
  }, [currentUser?.id, selectedOrderForChat?.id]);
  
  const [msgInput, setMsgInput] = useState('');
  const chatEndRef = useRef<HTMLDivElement>(null);

  const scrollToBottom = () => {
    chatEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  };
  
  // Cart & Checkout state
  const [cart, setCart] = useState<CartEntry[]>([]);
  const [showCheckoutModal, setShowCheckoutModal] = useState(false);
  const [paymentMethod, setPaymentMethod] = useState<'QRIS' | 'DANA'>('QRIS');
  const [paymentProof, setPaymentProof] = useState<string>('');
  
  // Game ID / Account credentials form
  const [gameUsername, setGameUsername] = useState('');
  const [gamePassword, setGamePassword] = useState('');
  const [orderNote, setOrderNote] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);

  // UI helpers
  const [copiedDana, setCopiedDana] = useState(false);
  const [showQrisExpand, setShowQrisExpand] = useState(false);
  const [orderSuccessNotice, setOrderSuccessNotice] = useState(false);
  const [viewingProofOrder, setViewingProofOrder] = useState<GameOrder | null>(null);
  const [expandedMediaUrl, setExpandedMediaUrl] = useState<string | null>(null);

  // Chat media upload state
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [isUploadingMedia, setIsUploadingMedia] = useState(false);

  // Web Notification state (appears on every login session until enabled)
  const [showNotifBanner, setShowNotifBanner] = useState<boolean>(() => {
    if (typeof window === 'undefined' || !('Notification' in window)) return false;
    if (Notification.permission === 'granted') return false;
    try {
      const dismissed = sessionStorage.getItem('entong_notif_dismissed_session');
      return dismissed !== 'true';
    } catch {
      return true;
    }
  });

  const playNotificationSound = () => {
    try {
      const AudioContext = window.AudioContext || (window as any).webkitAudioContext;
      if (!AudioContext) return;
      const ctx = new AudioContext();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(587.33, ctx.currentTime);
      osc.frequency.setValueAtTime(880, ctx.currentTime + 0.12);
      gain.gain.setValueAtTime(0.25, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.5);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.5);
    } catch (e) {}
  };

  const handleEnableNotifications = async () => {
    if (!('Notification' in window)) {
      console.warn('Browser Anda tidak mendukung Web Notifications.');
      return;
    }
    try {
      const perm = await Notification.requestPermission();
      if (perm === 'granted') {
        playNotificationSound();
        setShowNotifBanner(false);
        try {
          sessionStorage.setItem('entong_notif_dismissed_session', 'true');
        } catch {}
        new Notification('Entong Joki Store', { body: 'Notifikasi aktif! Kami siap memantau pesanan Anda.' });
      } else {
        console.error('Izin notifikasi ditolak/diblokir oleh pengguna.');
        setShowNotifBanner(false);
      }
    } catch (e) {
      console.error('Gagal meminta izin notifikasi:', e);
      setShowNotifBanner(false);
    }
  };

  // Trigger web notification and sound when new messages arrive from admin
  const prevChatLenRef = useRef(chats.length);
  useEffect(() => {
    if (chats.length > prevChatLenRef.current) {
      const latestChat = chats[chats.length - 1];
      if (latestChat && latestChat.sender_role !== 'CUSTOMER') {
        playNotificationSound();
        if ('Notification' in window && Notification.permission === 'granted') {
          new Notification('💬 Pesan Baru dari Admin', {
            body: latestChat.message || 'Anda menerima pesan baru dari admin Entong Store.',
          });
        }
      }
    }
    prevChatLenRef.current = chats.length;
  }, [chats.length]);

  // Filter orders belonging to current user
  const myOrders = orders.filter(o => 
    o.customer_id === currentUser?.id || 
    o.customer_phone === currentUser?.phone || 
    o.customer_name === currentUser?.name
  );

  // Pilar 3: Idle disconnect listener (5 minutes = 300,000 ms)
  const [isCustomerIdle, setIsCustomerIdle] = useState(false);
  const customerIdleTimerRef = useRef<NodeJS.Timeout | null>(null);
  const [customerReconnectTrigger, setCustomerReconnectTrigger] = useState(0);

  useEffect(() => {
    const resetIdleTimer = () => {
      setIsCustomerIdle(false);
      if (customerIdleTimerRef.current) clearTimeout(customerIdleTimerRef.current);
      customerIdleTimerRef.current = setTimeout(() => {
        setIsCustomerIdle(true);
      }, 5 * 60 * 1000); // 5 minutes
    };

    const events = ['mousemove', 'keydown', 'touchstart', 'click'];
    events.forEach(e => window.addEventListener(e, resetIdleTimer));
    resetIdleTimer();

    return () => {
      if (customerIdleTimerRef.current) clearTimeout(customerIdleTimerRef.current);
      events.forEach(e => window.removeEventListener(e, resetIdleTimer));
    };
  }, []);

  // Compute associated room IDs for current customer using canonical room resolver
  const customerRoomIds = useMemo(() => {
    const ids = new Set<string>();
    if (!currentUser?.id) return [];

    const myOrders = orders.filter(o => 
      o.customer_id === currentUser.id || 
      o.customer_phone === currentUser.phone || 
      o.customer_name === currentUser.name
    );

    if (selectedOrderForChat?.id) {
      ids.add(selectedOrderForChat.id);
      ids.add(resolveChatRoomId(selectedOrderForChat.id, myOrders));
    }

    myOrders.forEach(o => {
      ids.add(o.id);
      if (o.customer_id) ids.add(o.customer_id);
    });

    ids.add(currentUser.id);
    ids.add(`direct-${currentUser.id}`);

    const resolved = Array.from(ids).map(id => resolveChatRoomId(id, orders)).filter(Boolean);
    return Array.from(new Set(resolved));
  }, [currentUser?.id, selectedOrderForChat?.id, orders, currentUser?.phone, currentUser?.name]);

  // Subcollection real-time room chat listener across all customer room aliases
  const [subcollectionMessages, setSubcollectionMessages] = useState<ChatMessage[]>([]);

  useEffect(() => {
    if (customerRoomIds.length === 0) {
      setSubcollectionMessages([]);
      return;
    }

    let isSubscribed = true;
    const unsubscribes: (() => void)[] = [];
    const roomMsgsMap = new Map<string, ChatMessage[]>();

    const parseMessageDoc = (docSnap: any, roomId: string): ChatMessage => {
      const data = docSnap.data({ serverTimestamps: 'estimate' }) || {};
      const timestampDate = data.timestamp?.toDate ? data.timestamp.toDate() : (data.timestamp ? new Date(data.timestamp) : new Date());
      const createdIso = data.created || (timestampDate && !isNaN(timestampDate.getTime()) ? timestampDate.toISOString() : new Date().toISOString());
      return {
        id: data.id || docSnap.id,
        order_id: data.order_id || roomId,
        sender_id: data.sender_id || 'sys',
        sender_name: data.sender_name || 'Admin',
        sender_role: data.sender_role || 'ADMIN',
        message: data.message || data.text || '',
        is_read: !!data.is_read,
        created: createdIso,
        media_url: data.media_url || '',
        media_type: data.media_type || undefined,
        is_quick_reply: !!data.is_quick_reply,
      };
    };

    const updateAndMergeAllMessages = () => {
      if (!isSubscribed) return;
      const dedupeMap = new Map<string, ChatMessage>();

      roomMsgsMap.forEach((msgs) => {
        msgs.forEach(msg => {
          if (!msg) return;
          const msgText = (msg.message || '').trim();
          const msgCreated = msg.created || '';
          const msgSender = msg.sender_id || '';
          const primaryKey = msg.id && !msg.id.startsWith('doc-') ? msg.id : `${msgSender}_${msgCreated}_${msgText}`;

          if (!dedupeMap.has(primaryKey)) {
            dedupeMap.set(primaryKey, msg);
          }
        });
      });

      const sorted = Array.from(dedupeMap.values()).sort((a, b) => {
        const timeA = a.created ? new Date(a.created).getTime() : 0;
        const timeB = b.created ? new Date(b.created).getTime() : 0;
        return (isNaN(timeA) ? Date.now() : timeA) - (isNaN(timeB) ? Date.now() : timeB);
      });

      setSubcollectionMessages(sorted);
    };

    customerRoomIds.forEach(roomId => {
      try {
        const messagesRef = collection(db, 'chats', roomId, 'messages');
        const q = query(messagesRef, limit(100));
        const unsub = onSnapshot(q, (snap) => {
          if (!isSubscribed) return;
          const msgs = snap.docs.map(d => parseMessageDoc(d, roomId));
          roomMsgsMap.set(roomId, msgs);
          updateAndMergeAllMessages();
        }, (err) => {
          console.warn(`Snapshot error for room ${roomId}:`, err);
        });
        unsubscribes.push(unsub);
      } catch (e) {}
    });

    // Periodic polling every 3 seconds across customer room IDs to guarantee sync
    const syncInterval = setInterval(async () => {
      if (!isSubscribed) return;
      try {
        await Promise.all(customerRoomIds.map(async (roomId) => {
          try {
            const messagesRef = collection(db, 'chats', roomId, 'messages');
            const snap = await getDocs(query(messagesRef, limit(100)));
            if (snap && isSubscribed) {
              const msgs = snap.docs.map(d => parseMessageDoc(d, roomId));
              roomMsgsMap.set(roomId, msgs);
            }
          } catch {}
        }));
        updateAndMergeAllMessages();
      } catch {}
    }, 3000);

    return () => {
      isSubscribed = false;
      unsubscribes.forEach(fn => fn());
      clearInterval(syncInterval);
    };
  }, [customerRoomIds, customerReconnectTrigger]);

  // Active chat messages for selected order with rigorous deduplication
  const currentOrderChats = useMemo(() => {
    if (!selectedOrderForChat) return [];
    const resolvedTargetRoom = resolveChatRoomId(selectedOrderForChat.id, orders);

    const map = new Map<string, ChatMessage>();
    chats.forEach(c => {
      if (!c || !c.id || !c.id.startsWith('msg-')) return;
      const cRoom = resolveChatRoomId(c.order_id, orders);
      if (
        cRoom === resolvedTargetRoom || 
        c.order_id === selectedOrderForChat.id || 
        c.sender_id === selectedOrderForChat.customer_id
      ) {
        map.set(c.id, c);
      }
    });

    // Merge subcollection messages from real-time listener
    subcollectionMessages.forEach(c => {
      if (c) map.set(c.id, c);
    });

    const sorted = Array.from(map.values()).sort((a, b) => {
      const timeA = a?.created ? new Date(a.created).getTime() : 0;
      const timeB = b?.created ? new Date(b.created).getTime() : 0;
      return (isNaN(timeA) ? Date.now() : timeA) - (isNaN(timeB) ? Date.now() : timeB);
    });

    const result: ChatMessage[] = [];
    const seenMessageIds = new Set<string>();

    for (const msg of sorted) {
      if (!msg || !msg.id) continue;
      if (seenMessageIds.has(msg.id)) continue;
      seenMessageIds.add(msg.id);
      result.push(msg);
    }

    return result;
  }, [chats, subcollectionMessages, selectedOrderForChat, orders]);

  // Auto mark chats as read & auto scroll to bottom when in chat tab
  useEffect(() => {
    if (activeTab === 'chat' && selectedOrderForChat) {
      markChatAsRead(selectedOrderForChat.id, 'CUSTOMER');
      scrollToBottom();
    }
  }, [activeTab, selectedOrderForChat?.id]);

  const processMediaFile = async (file: File) => {
    if (!file || !selectedOrderForChat) return;

    setIsUploadingMedia(true);
    try {
      if (file.type.startsWith('image/')) {
        const compressedUrl = await compressImage(file, 800, 0.7);
        await sendMessage(selectedOrderForChat.id, '', compressedUrl, 'IMAGE');
      } else if (file.type.startsWith('video/')) {
        const compressedUrl = await compressVideo(file);
        await sendMessage(selectedOrderForChat.id, '', compressedUrl, 'VIDEO');
      } else {
        alert('Format file tidak didukung. Harap pilih foto atau video.');
      }
    } catch (err: any) {
      alert(err?.message || 'Gagal memproses file media.');
    } finally {
      setIsUploadingMedia(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleMediaUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) processMediaFile(file);
  };

  const handlePasteImage = (e: React.ClipboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) {
          e.preventDefault();
          processMediaFile(file);
          break;
        }
      }
    }
  };

  // Cart helper functions
  const addToCart = (item: GameItem) => {
    if (item.is_closed) {
      alert('Produk tidak tersedia, tunggu admin open order lagi');
      return;
    }
    setCart(prev => {
      const existing = prev.find(c => c.item.id === item.id);
      if (existing) {
        return prev.map(c => c.item.id === item.id ? { ...c, qty: c.qty + 1 } : c);
      }
      return [...prev, { item, qty: 1 }];
    });
  };

  const updateCartQty = (itemId: string, delta: number) => {
    setCart(prev => prev.map(c => {
      if (c.item.id === itemId) {
        const newQty = c.qty + delta;
        return newQty > 0 ? { ...c, qty: newQty } : null;
      }
      return c;
    }).filter(Boolean) as CartEntry[]);
  };

  const removeFromCart = (itemId: string) => {
    setCart(prev => prev.filter(c => c.item.id !== itemId));
  };

  const cartTotalItems = cart.reduce((acc, c) => acc + c.qty, 0);
  const cartTotalPrice = cart.reduce((acc, c) => acc + (c.item.price * c.qty), 0);

  useEffect(() => {
    if (selectedOrderForChat?.id) {
      markChatAsRead(selectedOrderForChat.id, 'CUSTOMER');
    }
  }, [selectedOrderForChat?.id, chats.length]);

  const handleCheckoutSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentUser || isSubmitting) return;

    if (cart.length === 0) {
      alert('Keranjang belanja Anda masih kosong.');
      return;
    }

    if (!paymentProof || !paymentProof.trim()) {
      alert('Wajib mengunggah screenshot / foto bukti transfer pembayaran sebelum melanjutkan!');
      return;
    }

    try {
      setIsSubmitting(true);
      
      // Group all items in cart into 1 single order
      let combinedGameName = cart[0].item.game_name;
      const allSameGame = cart.every(c => c.item.game_name === cart[0].item.game_name);
      if (!allSameGame) {
        combinedGameName = 'Grup Multi-Game';
      }

      const combinedPackageName = cart.length === 1
        ? `${cart[0].item.package_name} (x${cart[0].qty})`
        : `Grup Paket (${cart.length} Item: ${cart.map(c => `${c.item.package_name} x${c.qty}`).join(', ')})`;

      const itemBreakdown = cart.map(c => `- ${c.item.game_name} (${c.item.package_name}) x${c.qty} = Rp ${((c.item.price ?? 0) * c.qty)?.toLocaleString?.('id-ID')}`).join('\n');
      const combinedNote = cart.length === 1
        ? orderNote
        : `[Rincian ${cart.length} Item Dalam 1 Order Group]:\n${itemBreakdown}${orderNote ? `\n\nCatatan Tambahan: ${orderNote}` : ''}`;

      const newOrderId = await createOrder({
        customer_id: currentUser.id,
        customer_name: currentUser.name,
        customer_phone: currentUser.phone || '081234567890',
        game_name: combinedGameName,
        package_name: combinedPackageName,
        price: cartTotalPrice,
        status: 'BOOKING',
        game_username: gameUsername,
        game_password: gamePassword,
        login_method: '',
        note: combinedNote,
        payment_method: paymentMethod,
        payment_proof: paymentProof
      });

      setCart([]);
      setShowCheckoutModal(false);
      setGameUsername('');
      setGamePassword('');
      setOrderNote('');
      setPaymentProof('');
      setOrderSuccessNotice(true);
      setActiveTab('tracking');

      setTimeout(() => setOrderSuccessNotice(false), 5000);
    } catch (err) {
      console.error('Error creating order:', err);
      alert('Terjadi kendala saat memproses pesanan. Silakan coba beberapa saat lagi.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleSendChat = (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedOrderForChat || !msgInput.trim()) return;

    if (isMutedCurrently) {
      alert(`Akun Anda sedang di-mute selama 15 menit karena melakukan spam. Tersisa: ${formatCountdown(muteCountdown)}.`);
      return;
    }

    const now = Date.now();
    // Window time: 2 minutes (120,000 ms)
    const windowMs = 120000;
    const filtered = [...recentSentTimestamps, now].filter(t => now - t <= windowMs);
    setRecentSentTimestamps(filtered);

    // Anti-Spam threshold checks
    if (filtered.length >= 12) {
      // Sent >= 12 chats in 2 minutes (7 chats initial + 5 more chats during spam)
      muteUser(customerKey, 15);
      setShowSpamWarning(false);
      setRecentSentTimestamps([]);
      setMsgInput('');
      alert(`⚠️ SPAM TERDETEKSI! Anda mengirim ${filtered.length} pesan dalam kurun waktu kurang dari 2 menit.\n\nAkun Anda OTOMATIS DI-MUTE selama 15 menit.`);
      return;
    } else if (filtered.length >= 7) {
      // 7 chats threshold reached in 2 minutes
      setShowSpamWarning(true);
    }

    sendMessage(selectedOrderForChat.id, msgInput.trim());
    setMsgInput('');
  };

  const copyToClipboard = (text: string) => {
    navigator.clipboard.writeText(text);
    setCopiedDana(true);
    setTimeout(() => setCopiedDana(false), 2000);
  };

  const getStatusBadge = (status: OrderStatus) => {
    switch (status) {
      case 'BOOKING':
        return <span className="px-2.5 py-1 bg-amber-500/20 text-amber-300 border border-amber-500/40 rounded-full text-xs font-semibold flex items-center gap-1.5"><Clock className="w-3.5 h-3.5" /> Booking / Menunggu</span>;
      case 'ANTRIAN_LOGIN':
        return <span className="px-2.5 py-1 bg-blue-500/20 text-blue-300 border border-blue-500/40 rounded-full text-xs font-semibold flex items-center gap-1.5"><Clock className="w-3.5 h-3.5" /> Antrian Login</span>;
      case 'PROSES_WORKER':
        return <span className="px-2.5 py-1 bg-emerald-500/20 text-[#00E676] border border-[#00E676]/40 rounded-full text-xs font-semibold flex items-center gap-1.5 animate-pulse"><Gamepad2 className="w-3.5 h-3.5" /> Sedang Dikerjakan</span>;
      case 'BUTUH_LOGIN_ULANG':
        return <span className="px-2.5 py-1 bg-rose-500/20 text-rose-300 border border-rose-500/40 rounded-full text-xs font-semibold flex items-center gap-1.5"><AlertCircle className="w-3.5 h-3.5 text-rose-400" /> Butuh Login Ulang (OTP)</span>;
      case 'SELESAI':
        return <span className="px-2.5 py-1 bg-emerald-600/20 text-emerald-400 border border-emerald-500/40 rounded-full text-xs font-semibold flex items-center gap-1.5"><CheckCircle2 className="w-3.5 h-3.5" /> Selesai</span>;
      default:
        return <span className="px-2.5 py-1 bg-slate-700 text-slate-300 rounded-full text-xs">{status}</span>;
    }
  };

  return (
    <div className="min-h-screen bg-[#0b141a] text-slate-100 flex flex-col font-sans">
      
      {/* Web Notification Banner when logged in */}
      {showNotifBanner && currentUser && typeof window !== 'undefined' && 'Notification' in window && Notification.permission !== 'granted' && (
        <>
          {/* Desktop Notification Banner */}
          <div className="hidden md:flex bg-gradient-to-r from-emerald-950 via-[#111b21] to-teal-950 border-b border-[#00E676]/30 px-5 py-3 items-center justify-between gap-4 text-xs z-40 shadow-xl">
            <div className="flex items-center gap-3 min-w-0">
              <div className="w-10 h-10 rounded-2xl bg-[#005C4B]/60 border border-[#00E676]/40 flex items-center justify-center text-[#00E676] text-lg shrink-0">
                🔔
              </div>
              <div className="min-w-0">
                <span className="font-extrabold text-slate-100 text-sm block">Aktifkan Notifikasi Web Real-Time</span>
                <span className="text-xs text-slate-400 block truncate">Dapatkan pemberitahuan instan saat status pesanan joki berubah atau admin membalas pesan Anda di browser ini.</span>
              </div>
            </div>
            <div className="flex items-center gap-2.5 shrink-0">
              <button
                type="button"
                onClick={handleEnableNotifications}
                className="px-4 py-2 bg-[#00E676] hover:bg-[#00c853] text-[#111b21] font-black rounded-xl text-xs shadow-md transition-transform active:scale-95"
              >
                Aktifkan Sekarang
              </button>
              <button
                type="button"
                onClick={() => {
                  setShowNotifBanner(false);
                  try {
                    sessionStorage.setItem('entong_notif_dismissed_session', 'true');
                  } catch {}
                }}
                className="px-3 py-2 bg-[#202c33] hover:bg-slate-700 text-slate-300 font-bold rounded-xl text-xs border border-slate-700 transition-all"
              >
                Nanti
              </button>
            </div>
          </div>

          {/* Mobile Notification Banner (Small & Simple) */}
          <div className="flex md:hidden bg-[#182229] border-b border-emerald-500/30 px-3 py-2 items-center justify-between gap-2 text-xs z-45 shadow-md">
            <div className="flex items-center gap-2 min-w-0">
              <span className="text-base shrink-0">🔔</span>
              <span className="font-bold text-slate-200 text-xs truncate">Aktifkan Notifikasi Status Order</span>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={handleEnableNotifications}
                className="px-2.5 py-1 bg-[#00E676] text-[#111b21] font-black rounded-lg text-[11px]"
              >
                Aktifkan
              </button>
              <button
                type="button"
                onClick={() => {
                  setShowNotifBanner(false);
                  try {
                    sessionStorage.setItem('entong_notif_dismissed_session', 'true');
                  } catch {}
                }}
                className="px-2 py-1 bg-[#202c33] text-slate-300 font-bold rounded-lg text-[11px] border border-slate-700"
              >
                Nanti
              </button>
            </div>
          </div>
        </>
      )}
      
      {/* Top Header */}
      <header className="bg-[#111b21] border-b border-slate-800 px-3 py-2 sticky top-0 z-30 flex items-center justify-between shadow-md">
        <div className="flex items-center gap-2 min-w-0">
          <div className="relative shrink-0">
            {storeAvatarUrl ? (
              <img src={storeAvatarUrl} alt="Store Profile" className="w-9 h-9 rounded-full object-cover border border-[#00E676]/60 shadow" />
            ) : (
              <div className="w-9 h-9 rounded-full bg-[#005C4B]/80 border border-[#00E676]/60 flex items-center justify-center text-[#00E676] font-black text-xs shadow">
                ES
              </div>
            )}
            <span className={`absolute bottom-0 right-0 w-2.5 h-2.5 rounded-full border-2 border-[#111b21] ${adminStatus === 'ONLINE' ? 'bg-[#00E676] animate-pulse' : 'bg-amber-400'}`} />
          </div>

          <div className="min-w-0">
            <div className="flex items-center gap-1.5 leading-tight">
              <h1 className="text-xs font-bold text-slate-100 truncate">
                Entong Store
              </h1>
              <span className={`px-1.5 py-0.2 rounded text-[9px] font-extrabold shrink-0 ${
                adminStatus === 'ONLINE' ? 'bg-[#00E676]/20 text-[#00E676] border border-[#00E676]/40' : 'bg-amber-500/20 text-amber-300 border border-amber-500/40'
              }`}>
                {adminStatus === 'ONLINE' ? 'Online' : 'Offline'}
              </span>
            </div>
            <p className="text-[10px] text-emerald-400 font-medium truncate">Ready Melayani</p>
          </div>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <button
            onClick={handleEnableNotifications}
            className="p-2 bg-[#202c33] hover:bg-[#005C4B]/40 text-[#00E676] border border-[#00E676]/40 rounded-xl transition-all shadow active:scale-95 shrink-0 flex items-center justify-center relative"
            title="Aktifkan / Tes Notifikasi Web"
            aria-label="Notifikasi"
          >
            <Bell className="w-4 h-4 text-[#00E676]" />
            {typeof window !== 'undefined' && 'Notification' in window && Notification.permission !== 'granted' && (
              <span className="absolute -top-1 -right-1 w-2.5 h-2.5 bg-rose-500 rounded-full animate-ping" />
            )}
          </button>

          {cartTotalItems > 0 && (
            <button
              onClick={() => setShowCheckoutModal(true)}
              className="relative p-2 bg-[#005C4B] hover:bg-[#004d40] text-white rounded-xl text-xs font-bold flex items-center gap-1 border border-[#00E676]/40 shadow transition-all"
              title="Keranjang"
            >
              <ShoppingCart className="w-3.5 h-3.5 text-[#00E676]" />
              <span className="w-4 h-4 rounded-full bg-[#00E676] text-[#111b21] text-[9px] font-black flex items-center justify-center">
                {cartTotalItems}
              </span>
            </button>
          )}

          <button
            onClick={logout}
            className="p-2 bg-[#202c33] hover:bg-red-500/20 text-slate-300 hover:text-red-400 border border-slate-700 hover:border-red-500/40 rounded-xl transition-all shadow active:scale-95 shrink-0 flex items-center justify-center"
            title="Logout / Keluar"
            aria-label="Logout"
          >
            <LogOut className="w-4 h-4" />
          </button>
        </div>
      </header>

      {/* Store Status / Pengumuman Banner (Hides automatically when store is OPEN and message is empty) */}
      {(isStoreClosed || Boolean(storeClosedNoticeText && storeClosedNoticeText.trim().length > 0)) && (
        <div className="w-full px-3 py-2 text-xs sm:text-sm font-semibold flex items-center justify-center gap-2 shadow-md relative z-30 transition-all shrink-0 bg-[#032217] border-b border-[#00E676]/40 text-[#00E676]">
          <Clock className="w-4 h-4 shrink-0 text-[#00E676] animate-pulse" />
          <span className="text-center tracking-wide font-medium">
            {storeClosedNoticeText?.trim() || `⏰ Toko sedang tutup. Buka kembali pukul ${String(storeOpenHour || 9).padStart(2, '0')}:00 WIB`}
          </span>
        </div>
      )}

      {/* Navigation Tabs (HIDDEN ON MOBILE, ONLY VISIBLE ON DESKTOP) */}
      <div className="bg-[#111b21] border-b border-slate-800 px-4 hidden md:flex gap-6 text-sm font-semibold">
        <button
          onClick={() => setActiveTab('tracking')}
          className={`py-3 border-b-2 transition-all flex items-center gap-2 ${activeTab === 'tracking' ? 'border-[#00E676] text-[#00E676]' : 'border-transparent text-slate-400 hover:text-slate-200'}`}
        >
          <Clock className="w-4 h-4" /> Live Tracking Pesanan ({myOrders.length})
        </button>
        <button
          onClick={() => setActiveTab('catalog')}
          className={`py-3 border-b-2 transition-all flex items-center gap-2 ${activeTab === 'catalog' ? 'border-[#00E676] text-[#00E676]' : 'border-transparent text-slate-400 hover:text-slate-200'}`}
        >
          <ShoppingBag className="w-4 h-4" /> Katalog
          {cartTotalItems > 0 && (
            <span className="px-1.5 py-0.5 bg-[#00E676] text-[#111b21] text-[10px] font-black rounded-full">
              {cartTotalItems}
            </span>
          )}
        </button>
        <button
          onClick={() => {
            setSelectedOrderForChat({
              id: 'direct-' + (currentUser?.id || 'guest'),
              customer_id: currentUser?.id || '',
              customer_name: currentUser?.name || 'Customer',
              customer_phone: currentUser?.phone || '',
              game_name: 'Entong Chat Admin',
              package_name: 'Chat Langsung Tanpa Order',
              price: 0,
              status: 'PROSES_WORKER',
              created: new Date().toISOString()
            } as GameOrder);
            setActiveTab('chat');
          }}
          className={`py-3 border-b-2 transition-all flex items-center gap-2 ${activeTab === 'chat' ? 'border-[#00E676] text-[#00E676]' : 'border-transparent text-slate-400 hover:text-slate-200'}`}
        >
          <MessageSquare className="w-4 h-4" /> Chat Admin
        </button>
        <button
          onClick={() => setActiveTab('profile')}
          className={`md:hidden py-3 border-b-2 transition-all flex items-center gap-2 ${activeTab === 'profile' ? 'border-[#00E676] text-[#00E676]' : 'border-transparent text-slate-400 hover:text-slate-200'}`}
        >
          <User className="w-4 h-4" /> Profil
        </button>
      </div>

      {/* Main Container */}
      <main className={`flex-1 w-full mx-auto ${activeTab === 'chat' ? 'flex flex-col p-0' : 'max-w-4xl p-4 md:p-6 pb-24'}`}>
        
        {/* Success Toast Notice */}
        {orderSuccessNotice && (
          <div className="mb-4 p-4 bg-[#005C4B] border border-[#00E676] rounded-2xl text-white text-xs font-semibold flex items-center justify-between shadow-xl animate-bounce">
            <div className="flex items-center gap-2">
              <CheckCircle2 className="w-5 h-5 text-[#00E676]" />
              <span>Pesanan Joki Anda berhasil dibuat! Tim Admin & Worker Entong Store siap memproses.</span>
            </div>
            <button onClick={() => setOrderSuccessNotice(false)} className="text-white font-bold p-1">✕</button>
          </div>
        )}

        {/* 1. TRACKING & PROFIL TAB */}
        {(activeTab === 'profile' || activeTab === 'tracking') && (
          <div className="space-y-6">
            {/* LAYOUT GRID RESPONSIF: HEADER PROFIL DI KIRI/ATAS, RIWAYAT PESANAN DI KANAN/BAWAH */}
            <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
              
              {/* KARTU PROFIL PELANGGAN (HEADER PROFIL) & TOMBOL BANTUAN */}
              <div className="lg:col-span-1 space-y-4">
                <div className="bg-[#111b21] border border-slate-800 rounded-2xl p-5 text-slate-100 space-y-4 shadow-xl">
                  <div className="flex items-center gap-4 border-b border-slate-800 pb-4">
                    <div className="w-14 h-14 rounded-full bg-gradient-to-tr from-[#00E676] to-[#005C4B] flex items-center justify-center text-xl font-black text-[#111b21] shadow-lg shrink-0">
                      {currentUser?.name ? currentUser.name.slice(0, 2).toUpperCase() : 'CU'}
                    </div>
                    <div className="min-w-0 flex-1">
                      <h2 className="text-base font-bold text-white truncate">{currentUser?.name || 'Customer Entong'}</h2>
                      <p className="text-xs text-emerald-400 font-medium truncate">{currentUser?.email || 'customer@entongstore.com'}</p>
                      <span className="inline-block mt-1 px-2.5 py-0.5 bg-[#00E676]/20 border border-[#00E676]/40 rounded-md text-[10px] font-extrabold text-[#00E676]">
                        Akun Verified Pelanggan
                      </span>
                    </div>
                  </div>

                  <div className="space-y-2.5 text-xs text-slate-300">
                    <div className="flex justify-between items-center py-1 border-b border-slate-800/60">
                      <span className="text-slate-400">ID Pelanggan</span>
                      <span className="font-mono text-emerald-400 font-bold">#{currentUser?.id || 'CUST-001'}</span>
                    </div>
                    <div className="flex justify-between items-center py-1 border-b border-slate-800/60">
                      <span className="text-slate-400">No. HP / WhatsApp</span>
                      <span className="font-medium text-slate-200">{currentUser?.phone || '-'}</span>
                    </div>
                    <div className="flex justify-between items-center py-1 border-b border-slate-800/60">
                      <span className="text-slate-400">Total Pesanan</span>
                      <span className="font-bold text-white">{myOrders.length} Order</span>
                    </div>
                    <div className="flex justify-between items-center py-1">
                      <span className="text-slate-400">Status Akun</span>
                      <span className="text-[#00E676] font-semibold flex items-center gap-1">
                        <CheckCircle2 className="w-3.5 h-3.5" /> Aktif
                      </span>
                    </div>
                  </div>

                  {/* PILAR 5: TOMBOL BANTUAN LEBIH LANJUT (KHUSUS PADA TAB PROFIL) */}
                  <div className="pt-3 border-t border-slate-800/80 flex flex-col items-start gap-2">
                    <span className="text-[11px] font-semibold text-slate-400">Butuh Bantuan Kendala Akun?</span>
                    <a
                      href="https://www.sientong.com/"
                      target="_blank"
                      rel="noopener noreferrer"
                      className="w-full sm:w-fit inline-flex items-center justify-center gap-2 px-3.5 py-2 bg-[#032217] hover:bg-[#005C4B]/40 text-[#00E676] border border-[#00E676]/50 rounded-xl text-xs font-extrabold transition-all shadow-md active:scale-95 group"
                    >
                      <svg className="w-4 h-4 fill-current text-[#00E676] group-hover:scale-110 transition-transform" viewBox="0 0 24 24">
                        <path d="M.057 24l1.687-6.163c-1.041-1.804-1.588-3.849-1.587-5.946.003-6.556 5.338-11.891 11.893-11.891 3.181.001 6.167 1.24 8.413 3.488 2.245 2.248 3.481 5.236 3.48 8.414-.003 6.557-5.338 11.892-11.893 11.892-1.99-.001-3.951-.5-5.688-1.448l-6.305 1.654zm6.597-3.807c1.676.995 3.276 1.591 5.392 1.592 5.448 0 9.886-4.434 9.889-9.885.002-5.462-4.415-9.89-9.881-9.892-5.452 0-9.887 4.434-9.889 9.884-.001 2.225.651 3.891 1.746 5.634l-.999 3.648 3.742-.981zm11.387-5.464c-.074-.124-.272-.198-.57-.347-.297-.149-1.758-.868-2.031-.967-.272-.099-.47-.149-.669.149-.198.297-.768.967-.941 1.165-.173.198-.347.223-.644.074-.297-.149-1.255-.462-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.297-.347.446-.521.151-.172.2-.296.3-.495.099-.198.05-.372-.025-.521-.075-.148-.669-1.611-.916-2.206-.242-.579-.487-.501-.669-.51l-.57-.01c-.198 0-.52.074-.792.372s-1.04 1.016-1.04 2.479 1.065 2.876 1.213 3.074c.149.198 2.095 3.2 5.076 4.487.709.306 1.263.489 1.694.626.712.226 1.36.194 1.872.118.571-.085 1.758-.719 2.006-1.413.248-.695.248-1.29.173-1.414z"/>
                      </svg>
                      <span>Bantuan Lebih Lanjut</span>
                    </a>
                  </div>

                  <button
                    onClick={logout}
                    className="w-full mt-2 py-2.5 px-4 bg-rose-500/20 hover:bg-rose-500/30 text-rose-300 border border-rose-500/40 rounded-xl text-xs font-bold flex items-center justify-center gap-2 transition-all"
                  >
                    <LogOut className="w-4 h-4" /> Keluar Sesi Akun
                  </button>
                </div>
              </div>

              {/* DAFTAR RIWAYAT PESANAN (KOLOM KANAN / BAWAH) */}
              <div className="lg:col-span-2 space-y-4">
                <div className="bg-[#111b21] p-4 rounded-2xl border border-slate-800 flex items-center justify-between">
                  <div>
                    <h2 className="text-base font-bold text-slate-100">Status Live Joki Game Anda</h2>
                    <p className="text-xs text-slate-400">Pantau proses pengerjaan akun secara real-time dari worker profesional Entong Store.</p>
                  </div>
                  <button
                    onClick={() => setActiveTab('catalog')}
                    className="px-4 py-2 bg-[#00E676] text-[#111b21] rounded-xl text-xs font-bold flex items-center gap-1.5 shadow-md shadow-[#00E676]/20"
                  >
                    <Plus className="w-4 h-4" /> Order Paket
                  </button>
                </div>

              {myOrders.length === 0 ? (
                <div className="text-center py-16 bg-[#111b21] rounded-2xl border border-slate-800 p-8">
                  <Gamepad2 className="w-12 h-12 text-slate-600 mx-auto mb-3" />
                  <h3 className="text-base font-bold text-slate-300">Belum Ada Pesanan Joki</h3>
                  <p className="text-xs text-slate-500 mt-1 max-w-sm mx-auto">Silakan pilih paket joki game favorit Anda di menu katalog dan mulai order sekarang juga!</p>
                  <button
                    onClick={() => setActiveTab('catalog')}
                    className="mt-5 px-5 py-2.5 bg-[#00E676] text-[#111b21] font-bold rounded-xl text-xs shadow-lg shadow-[#00E676]/20"
                  >
                    Buka Katalog
                  </button>
                </div>
              ) : (
                <div className="grid gap-4">
                  {myOrders.map(order => (
                    <div key={order.id} className="bg-[#111b21] border border-slate-800 rounded-2xl p-5 shadow-lg relative overflow-hidden">
                      <div className="absolute top-0 right-0 w-32 h-32 bg-[#00E676]/5 rounded-bl-full pointer-events-none" />
                      
                      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-4 pb-3 border-b border-slate-800">
                        <div>
                          <span className="text-[10px] font-mono text-slate-500 uppercase tracking-widest">ID: #{order.id}</span>
                          <h3 className="text-lg font-bold text-slate-100 mt-0.5">{order.game_name} - <span className="text-[#00E676]">{order.package_name}</span></h3>
                        </div>
                        <div>{getStatusBadge(order.status)}</div>
                      </div>

                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs mb-4 bg-[#202c33]/40 p-3 rounded-xl border border-slate-800/80">
                        <div>
                          <span className="text-slate-400 block text-[10px] uppercase">Harga</span>
                          <span className="font-bold text-emerald-400 text-sm">Rp {(order?.price ?? 0)?.toLocaleString?.('id-ID')}</span>
                        </div>
                        <div>
                          <span className="text-slate-400 block text-[10px] uppercase">Login Akun</span>
                          <span className="font-semibold text-slate-200">{order?.login_method || 'Password'}</span>
                        </div>
                        <div>
                          <span className="text-slate-400 block text-[10px] uppercase">Worker Bertugas</span>
                          <span className="font-semibold text-slate-200">{order?.worker_name || 'Menunggu Penugasan'}</span>
                        </div>
                        <div>
                          <span className="text-slate-400 block text-[10px] uppercase">Metode Bayar</span>
                          <span className="text-slate-300 font-semibold uppercase">{order?.payment_method || 'QRIS'}</span>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-800/60">
                        <div className="text-[11px] text-slate-500">
                          Dibuat: {order?.created ? new Date(order.created)?.toLocaleString?.('id-ID') : '-'}
                        </div>

                        <div className="flex items-center gap-2">
                          {/* FITUR BUKTI TRANSFER PADA RIWAYAT ORDERAN */}
                          {order.payment_proof ? (
                            <button
                              onClick={() => setViewingProofOrder(order)}
                              className="px-3 py-1.5 bg-[#202c33] hover:bg-slate-700 text-[#00E676] font-bold rounded-xl text-xs flex items-center gap-1.5 border border-[#00E676]/30 transition-all"
                            >
                              <FileText className="w-3.5 h-3.5" /> Lihat Bukti Transfer
                            </button>
                          ) : (
                            <span className="px-2.5 py-1 bg-slate-800 text-slate-400 rounded-lg text-[11px]">
                              Belum Ada Bukti
                            </span>
                          )}

                          <button
                            onClick={() => {
                              setSelectedOrderForChat(order);
                              setActiveTab('chat');
                            }}
                            className="px-3.5 py-1.5 bg-[#005C4B] hover:bg-[#004d40] text-white font-bold rounded-xl text-xs flex items-center gap-1.5 shadow-md transition-all"
                          >
                            <MessageSquare className="w-3.5 h-3.5" /> Chat Admin
                          </button>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
        )}

        {/* 2. CATALOG TAB */}
        {activeTab === 'catalog' && (
          <div className="space-y-4 pb-16">
            {cartTotalItems > 0 && (
              <div className="flex justify-end">
                <button
                  onClick={() => setShowCheckoutModal(true)}
                  className="px-4 py-2 bg-[#00E676] text-[#111b21] font-bold rounded-xl text-xs flex items-center gap-2 shadow-lg shadow-[#00E676]/20"
                >
                  <ShoppingCart className="w-4 h-4" /> View Cart ({cartTotalItems})
                </button>
              </div>
            )}

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {[...items].sort((a, b) => {
                const aAvail = !a.is_closed && (a.stock === undefined || a.stock > 0);
                const bAvail = !b.is_closed && (b.stock === undefined || b.stock > 0);
                if (aAvail && !bAvail) return -1;
                if (!aAvail && bAvail) return 1;
                return 0;
              }).map(item => {
                const inCart = cart.find(c => c.item.id === item.id);
                const isUnavailable = item.is_closed || (item.stock !== undefined && item.stock <= 0);

                return (
                  <div key={item.id} className="bg-[#111b21] border border-slate-800 rounded-2xl p-5 flex flex-col justify-between hover:border-[#00E676]/40 transition-all shadow-lg min-h-[190px]">
                    <div>
                      <div className="flex items-center justify-between mb-2">
                        <span className="px-2.5 py-0.5 bg-[#00E676]/10 text-[#00E676] border border-[#00E676]/30 rounded-full text-[10px] font-bold uppercase">{item.game_name}</span>
                        <span className="text-xs font-mono text-slate-400">{item.estimated_time}</span>
                      </div>
                      <h3 className="text-base font-bold text-slate-100 mb-1">{item.package_name}</h3>
                      <p className="text-xs text-slate-400 leading-relaxed mb-4">{item.description}</p>
                    </div>

                    <div className="flex flex-col sm:flex-row sm:items-center justify-between pt-3 border-t border-slate-800 gap-3">
                      <div>
                        <span className="text-[10px] text-slate-500 uppercase block">Harga Paket</span>
                        <span className="text-lg font-black text-emerald-400">Rp {(item?.price ?? 0)?.toLocaleString?.('id-ID')}</span>
                      </div>

                      {isUnavailable ? (
                        <div className="w-full bg-red-950/50 border border-red-800 text-red-200 py-2.5 px-4 text-center rounded-xl font-bold text-xs shadow-sm flex items-center justify-center gap-2">
                          <span className="w-2 h-2 rounded-full bg-red-500 animate-pulse"></span>
                          <span>Produk Tidak Tersedia</span>
                        </div>
                      ) : (
                        <div className="flex items-center gap-2">
                          {/* + KERANJANG BUTTON */}
                          <button
                            type="button"
                            onClick={() => addToCart(item)}
                            className="px-3 py-2 bg-[#111b21] hover:bg-[#005C4B]/40 text-[#00E676] font-bold rounded-xl text-xs flex items-center gap-1.5 border border-[#00E676]/40 transition-all"
                          >
                            <Plus className="w-3.5 h-3.5 text-[#00E676]" />
                            + Keranjang {inCart ? `(${inCart.qty})` : ''}
                          </button>
                          
                          {/* BELI LANGSUNG BUTTON */}
                          <button
                            type="button"
                            onClick={() => {
                              addToCart(item);
                              setShowCheckoutModal(true);
                            }}
                            className="px-3.5 py-2 bg-green-500 hover:bg-green-600 text-white font-bold rounded-full text-xs flex items-center gap-1 shadow-md transition-all shrink-0"
                          >
                            Beli Langsung <ArrowRight className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* 3. CHAT TAB (SEAMLESS FULL-WIDTH OPTIMIZED FOR MOBILE) */}
        {activeTab === 'chat' && selectedOrderForChat && (
          <div className="flex-1 flex flex-col bg-[#0b141a] h-[calc(100vh-125px)] md:h-[72vh] w-full overflow-hidden">
            {/* CHAT MESSAGES BODY (Full-Height & Seamless) */}
            <div 
              className="flex-1 p-3.5 overflow-y-auto space-y-3 bg-[#0b141a]" 
              style={{ backgroundImage: 'radial-gradient(circle, #202c33 1px, transparent 1px)', backgroundSize: '24px 24px' }}
            >
              <div className="text-center my-1">
                <span className="px-3 py-1 bg-[#182229] text-slate-400 text-[10px] rounded-lg border border-slate-700/60 shadow-sm inline-block">
                  Pesan terenkripsi khusus Order #{selectedOrderForChat.id}
                </span>
              </div>

              {currentOrderChats?.map(chat => {
                if (!chat) return null;
                const messageText = chat.message || (chat as any).text || '';
                const isSystemMsg = !!(messageText && (messageText.includes('STATUS UPDATE') || messageText.includes('UPDATE STATUS') || messageText.includes('STATUS ORDER') || messageText.includes('[STATUS')));
                
                const safeDate = chat.created ? new Date(chat.created) : new Date();
                const timeStr = isNaN(safeDate.getTime()) 
                  ? new Date().toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' }) 
                  : safeDate.toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' });

                if (isSystemMsg) {
                  const cleanMsg = messageText.replace(/^📋\s*STATUS\s*(UPDATE|ORDER)\s*#[^\n]*\n?/gi, '').trim() || messageText;
                  return (
                    <div key={chat.id || Math.random().toString()} className="flex justify-center my-1.5 px-2 w-full">
                      <div className="bg-[#111b21] border border-emerald-500/30 rounded-xl px-3 py-1.5 max-w-xs sm:max-w-sm text-center shadow-sm">
                        <div className="flex items-center justify-center gap-1.5 text-[#00E676] font-bold text-[10px] uppercase tracking-wider mb-0.5">
                          <span className="w-1.5 h-1.5 rounded-full bg-[#00E676] animate-pulse" />
                          <span>STATUS ORDER</span>
                        </div>
                        <div className="text-slate-200 text-[11px] font-medium leading-snug whitespace-pre-wrap">
                          {renderMessageText(cleanMsg)}
                        </div>
                        <div className="text-[9px] text-emerald-400/60 mt-1">
                          {timeStr}
                        </div>
                      </div>
                    </div>
                  );
                }

                const isMe = chat.sender_id === currentUser?.id;
                const bubbleClass = chat.is_quick_reply
                  ? 'bg-gradient-to-r from-emerald-950 to-teal-950 border border-emerald-500/70 text-emerald-50 shadow-xl'
                  : (isMe ? 'bg-[#005C4B] text-white rounded-br-none' : 'bg-[#202c33] text-slate-100 rounded-bl-none border border-slate-700/60');
                return (
                  <div key={chat.id || Math.random().toString()} className={`flex ${isMe ? 'justify-end' : 'justify-start'}`}>
                    <div className={`max-w-[85%] sm:max-w-[75%] rounded-2xl px-3.5 py-2 shadow-md text-xs relative ${bubbleClass}`}>
                      {!isMe && (() => {
                        const isOwner = chat.sender_role === 'OWNER' || chat.sender_name === 'Ceo Entong' || chat.sender_id === 'u-owner-own';
                        return (
                          <div className={`text-[10px] font-bold mb-0.5 flex items-center gap-1 ${isOwner ? 'text-amber-300 font-extrabold' : 'text-[#00E676]'}`}>
                            {isOwner ? '👑 Ceo Entong (Owner)' : `${chat.sender_name || 'Admin'} (${chat.sender_role || 'ADMIN'})`}
                          </div>
                        );
                      })()}
                      {messageText && <p className="leading-relaxed whitespace-pre-wrap">{renderMessageText(messageText)}</p>}
                      
                      {chat.is_quick_reply && (
                        <div className="text-[9px] font-bold text-emerald-400 mt-1 uppercase tracking-wider flex items-center gap-1 border-t border-emerald-500/30 pt-1">
                          <span>⚡ Sistem • Pesan Otomatis</span>
                        </div>
                      )}
                      
                      {/* MEDIA ATTACHMENTS (IMAGE / VIDEO) */}
                      {chat.media_url && (
                        <div className="my-1.5 max-w-xs">
                          {chat.media_type === 'IMAGE' ? (
                            <img
                              src={chat.media_url}
                              alt="Foto Chat"
                              onClick={() => setExpandedMediaUrl(chat.media_url!)}
                              className="w-full max-h-56 object-cover rounded-xl border border-slate-700/80 cursor-pointer hover:opacity-90 transition-opacity shadow"
                            />
                          ) : (
                            <video
                              src={chat.media_url}
                              controls
                              className="w-full max-h-56 rounded-xl border border-slate-700/80 bg-black shadow"
                            />
                          )}
                        </div>
                      )}

                      {/* READ RECEIPTS CHECKMARKS */}
                      <div className={`text-[9px] mt-1 flex items-center justify-end gap-1 ${isMe ? 'text-emerald-200' : 'text-slate-400'}`}>
                        <span>{timeStr}</span>
                        {isMe && (
                          <span className={`font-bold flex items-center gap-0.5 ${chat.is_read ? 'text-[#00E676]' : 'text-slate-400'}`} title={chat.is_read ? 'Telah dibaca admin' : 'Terkirim (belum dibaca)'}>
                            {chat.is_read ? '✓✓' : '✓'}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
              <div ref={chatEndRef} />
            </div>

            {/* Anti-Spam Warning Banner */}
            {showSpamWarning && !isMutedCurrently && (
              <div className="bg-amber-950/90 border-t border-amber-500/80 px-4 py-2.5 flex items-center justify-between text-xs text-amber-200 shrink-0 shadow-lg">
                <div className="flex items-center gap-2.5 min-w-0">
                  <AlertCircle className="w-4 h-4 text-amber-400 shrink-0 animate-bounce" />
                  <p className="text-[11px] leading-tight">
                    <strong className="text-amber-300">Peringatan Anti-Spam:</strong> Anda telah mengirim 7+ pesan dalam kurun kurang dari 2 menit. Mohon tidak spam! Jika lanjut mengirim 5 pesan lagi, akun akan <strong className="text-rose-300">DI-MUTE selama 15 menit</strong>.
                  </p>
                </div>
                <button type="button" onClick={() => setShowSpamWarning(false)} className="text-amber-400 font-bold px-2 py-0.5 hover:bg-amber-900/50 rounded transition-colors shrink-0">✕</button>
              </div>
            )}

            {/* Muted Banner or Standard Chat Input */}
            {isMutedCurrently ? (
              <div className="bg-rose-950/95 border-t border-rose-600/80 p-3.5 flex flex-col items-center justify-center text-center space-y-1.5 shrink-0 mb-14 md:mb-0 shadow-2xl">
                <div className="text-rose-300 font-black flex items-center gap-1.5 text-xs">
                  <AlertCircle className="w-4 h-4 text-rose-400 animate-pulse" />
                  AKUN ANDA SEDANG DI-MUTE KARENA SPAM!
                </div>
                <p className="text-slate-300 text-[11px] max-w-md">
                  Anda telah mengirim terlalu banyak pesan dalam waktu singkat. Anda tidak dapat mengirim pesan selama masa cooldown.
                </p>
                <div className="mt-1 px-4 py-1.5 bg-rose-500/20 border border-rose-400/50 rounded-full text-rose-200 font-mono font-extrabold text-xs animate-pulse">
                  Waktu Cooldown Tersisa: {formatCountdown(muteCountdown)}
                </div>
              </div>
            ) : (
              <form onSubmit={handleSendChat} className="bg-[#202c33] p-2.5 border-t border-slate-700 flex items-center gap-2 shrink-0 mb-14 md:mb-0">
                <input
                  type="file"
                  ref={fileInputRef}
                  onChange={handleMediaUpload}
                  accept="image/*,video/*"
                  className="hidden"
                />
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={isUploadingMedia}
                  className="p-2.5 bg-[#111b21] hover:bg-slate-700 text-slate-300 hover:text-[#00E676] rounded-xl border border-slate-700 transition-colors shrink-0"
                  title="Kirim Foto / Video (Dikompres)"
                >
                  {isUploadingMedia ? <RefreshCw className="w-4 h-4 animate-spin text-[#00E676]" /> : <Paperclip className="w-4 h-4" />}
                </button>
                <input
                  type="text"
                  value={msgInput}
                  onChange={e => setMsgInput(e.target.value)}
                  onPaste={handlePasteImage}
                  placeholder="Ketik pesan WhatsApp atau Paste (Ctrl+V) Gambar..."
                  className="flex-1 px-3.5 py-2 bg-[#111b21] border border-slate-700 rounded-xl text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-[#00E676]"
                />
                <button
                  type="submit"
                  className="p-2.5 bg-[#00E676] hover:bg-[#00c853] text-[#111b21] rounded-xl shadow-lg transition-all font-bold"
                >
                  <Send className="w-4 h-4" />
                </button>
              </form>
            )}
          </div>
        )}
      </main>

      {/* FIXED BOTTOM NAVIGATION BAR (3 ITEMS ONLY - MOBILE ONLY) */}
      <nav className="fixed bottom-0 left-0 right-0 z-40 bg-[#111b21] border-t border-slate-800 px-4 py-2 md:hidden grid grid-cols-3 items-center justify-around shadow-2xl">
        <button
          onClick={() => {
            setSelectedOrderForChat({
              id: 'direct-' + (currentUser?.id || 'guest'),
              customer_id: currentUser?.id || '',
              customer_name: currentUser?.name || 'Customer',
              customer_phone: currentUser?.phone || '',
              game_name: 'Entong Chat Admin',
              package_name: 'Chat Langsung Tanpa Order',
              price: 0,
              status: 'PROSES_WORKER',
              created: new Date().toISOString()
            } as GameOrder);
            setActiveTab('chat');
          }}
          className={`flex flex-col items-center gap-1 transition-all ${activeTab === 'chat' ? 'text-[#00E676] font-bold' : 'text-slate-400 hover:text-slate-200'}`}
        >
          <MessageSquare className="w-5 h-5" />
          <span className="text-[10px] font-semibold">Chat</span>
        </button>

        <button
          onClick={() => setActiveTab('profile')}
          className={`flex flex-col items-center gap-1 transition-all ${activeTab === 'profile' || activeTab === 'tracking' ? 'text-[#00E676] font-bold' : 'text-slate-400 hover:text-slate-200'}`}
        >
          <User className="w-5 h-5" />
          <span className="text-[10px] font-semibold">Profil</span>
        </button>

        <button
          onClick={() => setActiveTab('catalog')}
          className={`flex flex-col items-center gap-1 transition-all relative ${activeTab === 'catalog' ? 'text-[#00E676] font-bold' : 'text-slate-400 hover:text-slate-200'}`}
        >
          <div className="relative">
            <ShoppingBag className="w-5 h-5" />
            {cartTotalItems > 0 && (
              <span className="absolute -top-1 -right-2 w-4 h-4 rounded-full bg-[#00E676] text-[#111b21] text-[9px] font-black flex items-center justify-center">
                {cartTotalItems}
              </span>
            )}
          </div>
          <span className="text-[10px] font-semibold">Order</span>
        </button>
      </nav>

      {/* SHOPPING CART & DYNAMIC CHECKOUT MODAL */}
      {showCheckoutModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 backdrop-blur-sm p-4 overflow-y-auto">
          <div className="w-full max-w-lg bg-[#111b21] border border-[#00E676]/40 rounded-2xl shadow-2xl overflow-hidden text-slate-100 my-8">
            <div className="bg-[#202c33] p-4 border-b border-slate-700 flex items-center justify-between">
              <h3 className="text-sm font-bold text-slate-100 flex items-center gap-2">
                <ShoppingCart className="w-4 h-4 text-[#00E676]" />
                Keranjang Belanja & Checkout Entong Store
              </h3>
              <button onClick={() => setShowCheckoutModal(false)} className="text-slate-400 hover:text-slate-100 text-sm font-bold px-2">✕</button>
            </div>

            <form onSubmit={handleCheckoutSubmit} className="p-5 space-y-5 max-h-[80vh] overflow-y-auto">
              
              {/* CART ITEMS LIST */}
              <div className="space-y-2">
                <label className="block text-xs font-bold text-slate-300">Rincian Paket Joki Game Dalam Keranjang</label>
                {cart.length === 0 ? (
                  <p className="text-xs text-slate-500 italic p-3 bg-[#202c33] rounded-xl text-center">Keranjang Anda masih kosong.</p>
                ) : (
                  <div className="space-y-2">
                    {cart.map(entry => (
                      <div key={entry.item.id} className="p-3 bg-[#202c33] rounded-xl border border-slate-700 flex items-center justify-between text-xs">
                        <div>
                          <div className="font-bold text-[#00E676]">{entry.item.game_name}</div>
                          <div className="text-slate-200">{entry.item.package_name}</div>
                          <div className="text-emerald-400 font-semibold">Rp {(entry?.item?.price ?? 0)?.toLocaleString?.('id-ID')} / unit</div>
                        </div>

                        <div className="flex items-center gap-3">
                          <div className="flex items-center border border-slate-600 rounded-lg overflow-hidden bg-[#111b21]">
                            <button
                              type="button"
                              onClick={() => updateCartQty(entry.item.id, -1)}
                              className="px-2 py-1 text-slate-300 hover:bg-slate-700 font-bold"
                            >
                              -
                            </button>
                            <span className="px-2.5 text-xs font-bold text-slate-100">{entry.qty}</span>
                            <button
                              type="button"
                              onClick={() => updateCartQty(entry.item.id, 1)}
                              className="px-2 py-1 text-slate-300 hover:bg-slate-700 font-bold"
                            >
                              +
                            </button>
                          </div>

                          <button
                            type="button"
                            onClick={() => removeFromCart(entry.item.id)}
                            className="p-1.5 text-rose-400 hover:text-rose-300 hover:bg-rose-950/40 rounded-lg transition-colors"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </div>
                      </div>
                    ))}

                    <div className="p-3 bg-[#005C4B]/30 border border-[#00E676]/30 rounded-xl flex items-center justify-between font-bold text-xs">
                      <span>Total Biaya Pesanan:</span>
                      <span className="text-base text-emerald-400">Rp {(cartTotalPrice ?? 0)?.toLocaleString?.('id-ID')}</span>
                    </div>
                  </div>
                )}
              </div>

              {/* GAME ID & ACCOUNT FORM (ROBLOX & OTHERS) */}
              <div className="space-y-3 pt-2 border-t border-slate-800">
                <label className="block text-xs font-bold text-slate-300">Data Akun Game Target Joki</label>

                <div>
                  <label className="block text-[11px] text-slate-400 mb-1">Username Akun / ID Roblox</label>
                  <input
                    type="text"
                    required
                    value={gameUsername}
                    onChange={e => setGameUsername(e.target.value)}
                    placeholder="Contoh: @entong"
                    className="w-full px-3.5 py-2.5 bg-[#202c33] border border-slate-700 rounded-xl text-xs text-slate-100 focus:outline-none focus:border-[#00E676]"
                  />
                </div>

                <div>
                  <label className="block text-[11px] text-slate-400 mb-1">Password / Kode Backup / Kode Verifikasi</label>
                  <input
                    type="password"
                    required
                    value={gamePassword}
                    onChange={e => setGamePassword(e.target.value)}
                    placeholder="Masukkan Password / Kode Backup / Kode Verifikasi"
                    className="w-full px-3.5 py-2.5 bg-[#202c33] border border-slate-700 rounded-xl text-xs text-slate-100 focus:outline-none focus:border-[#00E676]"
                  />
                </div>

                <div>
                  <label className="block text-[11px] text-slate-400 mb-1">Catatan Khusus untuk Worker (Opsional)</label>
                  <input
                    type="text"
                    value={orderNote}
                    onChange={e => setOrderNote(e.target.value)}
                    placeholder="Contoh: Minta simpan item / hero favorit"
                    className="w-full px-3.5 py-2.5 bg-[#202c33] border border-slate-700 rounded-xl text-xs text-slate-100 focus:outline-none focus:border-[#00E676]"
                  />
                </div>
              </div>

              {/* DYNAMIC PAYMENT METHOD SELECTION (QRIS / DANA) */}
              <div className="space-y-3 pt-2 border-t border-slate-800">
                <label className="block text-xs font-bold text-slate-300">Pilih Metode Pembayaran</label>

                <div className="grid grid-cols-2 gap-3">
                  <button
                    type="button"
                    onClick={() => setPaymentMethod('QRIS')}
                    className={`p-3 rounded-xl border flex items-center gap-2.5 text-xs font-bold transition-all ${paymentMethod === 'QRIS' ? 'bg-[#005C4B]/40 border-[#00E676] text-white' : 'bg-[#202c33] border-slate-700 text-slate-400'}`}
                  >
                    <QrCode className="w-4 h-4 text-[#00E676]" />
                    <span>QRIS (All Bank / E-Wallet)</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => setPaymentMethod('DANA')}
                    className={`p-3 rounded-xl border flex items-center gap-2.5 text-xs font-bold transition-all ${paymentMethod === 'DANA' ? 'bg-[#005C4B]/40 border-[#00E676] text-white' : 'bg-[#202c33] border-slate-700 text-slate-400'}`}
                  >
                    <CreditCard className="w-4 h-4 text-blue-400" />
                    <span>Transfer DANA</span>
                  </button>
                </div>

                {/* QRIS PAYMENT DISPLAY */}
                {paymentMethod === 'QRIS' && (
                  <div className="bg-[#202c33] p-4 rounded-2xl border border-slate-700 flex flex-col items-center space-y-3 text-center">
                    <span className="text-xs font-bold text-slate-200">Scan Barcode QRIS di Bawah Ini:</span>
                    <img 
                      src={qrisImageUrl} 
                      alt="QRIS Barcode" 
                      className="w-44 h-44 object-contain bg-white p-2 rounded-xl border border-slate-600 shadow-lg cursor-pointer"
                      onClick={() => setShowQrisExpand(true)}
                    />
                    <button
                      type="button"
                      onClick={() => setShowQrisExpand(true)}
                      className="text-[11px] text-[#00E676] hover:underline flex items-center gap-1 font-semibold"
                    >
                      <Eye className="w-3.5 h-3.5" /> Perbesar / Simpan Barcode QRIS
                    </button>
                  </div>
                )}

                {/* DANA PAYMENT DISPLAY */}
                {paymentMethod === 'DANA' && (
                  <div className="bg-[#202c33] p-4 rounded-2xl border border-slate-700 space-y-3 text-xs">
                    <span className="block font-bold text-slate-200">Rincian Transfer E-Wallet DANA Admin:</span>
                    <div className="p-3 bg-[#111b21] rounded-xl border border-slate-700 flex items-center justify-between">
                      <div>
                        <span className="text-[10px] text-slate-400 block">Nomor DANA</span>
                        <span className="font-mono font-bold text-slate-100 text-sm">{danaNumber}</span>
                        <span className="text-[10px] text-emerald-400 block mt-0.5">A/N: {danaName}</span>
                      </div>

                      <button
                        type="button"
                        onClick={() => copyToClipboard(danaNumber)}
                        className="px-3 py-1.5 bg-[#00E676] text-[#111b21] font-bold rounded-lg text-xs flex items-center gap-1 shadow-md"
                      >
                        {copiedDana ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                        {copiedDana ? 'Tersalin' : 'Salin'}
                      </button>
                    </div>
                  </div>
                )}

                {/* UPLOAD BUKTI TRANSFER */}
                <div className="space-y-2 pt-1">
                  <div className="flex items-center justify-between">
                    <label className="block text-[11px] font-bold text-slate-300">
                      Upload Struk / Bukti Transfer Pembayaran <span className="text-rose-400 font-extrabold">*Wajib</span>
                    </label>
                    {!paymentProof && (
                      <span className="text-[10px] text-amber-400 font-bold animate-pulse">Belum Diupload</span>
                    )}
                  </div>
                  <label className={`block w-full text-center py-3.5 px-4 bg-[#202c33] hover:bg-slate-700 text-slate-200 font-bold rounded-xl text-xs cursor-pointer border ${!paymentProof ? 'border-dashed border-rose-500/80 bg-rose-950/10' : 'border-emerald-500 bg-emerald-950/20'} transition-all`}>
                    <Upload className={`w-4 h-4 mx-auto mb-1 ${!paymentProof ? 'text-rose-400' : 'text-[#00E676]'}`} />
                    {paymentProof ? '✓ Bukti Transfer Terupload (Klik untuk Ganti)' : 'Pilih Foto Bukti Transfer (WAJIB DILAMPIRKAN)'}
                    <input
                      type="file"
                      accept="image/*"
                      required
                      className="hidden"
                      onChange={async e => {
                        const file = e.target.files?.[0];
                        if (file) {
                          try {
                            const compressed = await compressImageFile(file);
                            setPaymentProof(compressed);
                          } catch (err) {
                            console.error('Error compressing image:', err);
                            const reader = new FileReader();
                            reader.onloadend = () => {
                              setPaymentProof(reader.result as string);
                            };
                            reader.readAsDataURL(file);
                          }
                        }
                      }}
                    />
                  </label>

                  {paymentProof && (
                    <div className="mt-2 text-center">
                      <img src={paymentProof} alt="Bukti Transfer" className="h-24 mx-auto rounded-lg border border-slate-700 shadow" />
                    </div>
                  )}
                </div>
              </div>

              {/* ACTION BUTTONS */}
              <div className="flex gap-3 pt-3 border-t border-slate-800">
                <button
                  type="button"
                  onClick={() => setShowCheckoutModal(false)}
                  className="flex-1 py-2.5 bg-[#202c33] hover:bg-slate-700 text-slate-300 font-bold rounded-xl text-xs"
                >
                  Batal
                </button>
                <button
                  type="submit"
                  onClick={(e) => {
                    if (!paymentProof) {
                      e.preventDefault();
                      alert('⚠️ Harap upload bukti transfer pembayaran terlebih dahulu agar pesanan joki dapat dikonfirmasi dan diverifikasi oleh admin!');
                      return;
                    }
                  }}
                  className="flex-1 py-3 bg-[#00E676] hover:bg-[#00c853] text-[#111b21] font-black rounded-xl text-xs shadow-lg shadow-[#00E676]/20 transition-all cursor-pointer flex items-center justify-center gap-1.5"
                >
                  {paymentProof ? `✓ Konfirmasi & Bayar Joki (Rp ${(cartTotalPrice ?? 0)?.toLocaleString?.('id-ID')})` : '⚠️ Upload Bukti Bayar Dulu'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* LIGHTBOX MODAL BUKTI TRANSFER CUSTOMER */}
      {viewingProofOrder && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/90 p-4">
          <div className="relative bg-[#111b21] p-5 rounded-2xl border border-slate-700 text-center max-w-md w-full shadow-2xl">
            <button 
              onClick={() => setViewingProofOrder(null)}
              className="absolute top-3 right-3 text-slate-400 hover:text-white p-1"
            >
              <X className="w-5 h-5" />
            </button>
            <h3 className="text-sm font-bold text-slate-100 mb-1">Bukti Transfer Order #{viewingProofOrder.id}</h3>
            <p className="text-xs text-slate-400 mb-4">{viewingProofOrder.game_name} - {viewingProofOrder.package_name}</p>
            
            {viewingProofOrder.payment_proof ? (
              <img 
                src={viewingProofOrder.payment_proof} 
                alt="Bukti Transfer Customer" 
                className="w-full max-h-96 object-contain bg-slate-900 rounded-xl border border-slate-700 shadow-md p-1 mx-auto" 
              />
            ) : (
              <div className="p-8 bg-slate-900 rounded-xl text-slate-500 text-xs italic">
                Belum ada foto bukti transfer yang diunggah untuk orderan ini.
              </div>
            )}
            
            <div className="mt-4 flex items-center justify-between text-xs text-slate-400 pt-3 border-t border-slate-800">
              <span>Metode: <strong className="text-slate-200">{viewingProofOrder.payment_method || 'QRIS'}</strong></span>
              <span>Total: <strong className="text-emerald-400">Rp {(viewingProofOrder?.price ?? 0)?.toLocaleString?.('id-ID')}</strong></span>
            </div>
          </div>
        </div>
      )}

      {/* FULL EXPANDED QRIS MODAL */}
      {showQrisExpand && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/90 p-4" onClick={() => setShowQrisExpand(false)}>
          <div className="relative bg-[#111b21] p-4 sm:p-6 rounded-2xl border border-slate-700 text-center max-w-lg w-full max-h-[95vh] overflow-y-auto" onClick={e => e.stopPropagation()}>
            <button 
              onClick={() => setShowQrisExpand(false)}
              className="absolute top-3 right-3 text-slate-400 hover:text-white p-1 bg-[#202c33] rounded-full"
            >
              <X className="w-5 h-5" />
            </button>
            <h3 className="text-sm font-bold text-slate-100 mb-3">Barcode QRIS Resmi Entong Store</h3>
            <img 
              src={qrisImageUrl} 
              alt="QRIS Expanded" 
              className="w-full max-h-[75vh] object-contain mx-auto bg-white p-3 rounded-xl shadow-2xl" 
            />
            <p className="text-xs text-slate-400 mt-3">Scan menggunakan GoPay, OVO, DANA, ShopeePay, BCA Mobile, Mandiri, dll.</p>
          </div>
        </div>
      )}

      {/* LIGHTBOX MODAL CHAT MEDIA (FOTO/VIDEO) */}
      {expandedMediaUrl && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/90 p-4" onClick={() => setExpandedMediaUrl(null)}>
          <div className="relative max-w-2xl w-full text-center" onClick={e => e.stopPropagation()}>
            <button 
              onClick={() => setExpandedMediaUrl(null)}
              className="absolute -top-10 right-0 text-slate-300 hover:text-white p-2"
            >
              <X className="w-6 h-6" />
            </button>
            <img 
              src={expandedMediaUrl} 
              alt="Preview Gambar Chat" 
              className="w-full max-h-[85vh] object-contain rounded-2xl border border-slate-700 shadow-2xl mx-auto" 
            />
          </div>
        </div>
      )}

    </div>
  );
};
