const admin = require('firebase-admin');

// Initialize Firebase Admin
const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_KEY);

if (!admin.apps.length) {
  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount)
  });
}

module.exports = async (req, res) => {
  // Set CORS headers
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  // Handle preflight OPTIONS request
  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  // Only allow POST requests
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    // Check for secret key
    const { key } = req.body;
    const validKey = process.env.CRON_SECRET_KEY;
    
    if (!key || key !== validKey) {
      console.error('Invalid cron key provided');
      return res.status(403).json({ error: 'Forbidden: Invalid key' });
    }

    console.log('🔔 Notifya - Checking for due orders...');
    
    const db = admin.firestore();
    const now = new Date();
    
    // Round to current minute to avoid missing orders
    const currentTime = new Date(now.getFullYear(), now.getMonth(), now.getDate(), now.getHours(), now.getMinutes());
    console.log('Checking time:', currentTime.toISOString());

    // 1. Check for orders due NOW
    const dueNowOrders = await db.collection('orders')
      .where('deliveryDateTime', '==', currentTime)
      .where('status', '==', 'active')
      .where('notified', '!=', true)
      .get();

    console.log(`Found ${dueNowOrders.size} orders due now`);

    // 2. Check for orders due in 15 minutes (advanced warning)
    const warningTime = new Date(currentTime.getTime() + (15 * 60 * 1000));
    const dueSoonOrders = await db.collection('orders')
      .where('deliveryDateTime', '==', warningTime)
      .where('status', '==', 'active')
      .where('notified15min', '!=', true)
      .get();

    console.log(`Found ${dueSoonOrders.size} orders due in 15 minutes`);

    let notificationsSent = 0;

    // Process orders due NOW
    for (const orderDoc of dueNowOrders.docs) {
      try {
        const order = orderDoc.data();
        await sendNotification(order, 'due_now');
        await orderDoc.ref.update({ notified: true });
        notificationsSent++;
        console.log(`✅ Sent due now notification for: ${order.customerName}`);
      } catch (error) {
        console.error(`Error processing order ${orderDoc.id}:`, error);
      }
    }

    // Process orders due in 15 minutes
    for (const orderDoc of dueSoonOrders.docs) {
      try {
        const order = orderDoc.data();
        await sendNotification(order, '15_min_warning');
        await orderDoc.ref.update({ notified15min: true });
        notificationsSent++;
        console.log(`⚠️ Sent 15min warning for: ${order.customerName}`);
      } catch (error) {
        console.error(`Error processing 15min warning for ${orderDoc.id}:`, error);
      }
    }

    // Send success response
    res.status(200).json({
      success: true,
      message: `Processed ${notificationsSent} notifications`,
      stats: {
        dueNow: dueNowOrders.size,
        dueSoon: dueSoonOrders.size,
        notificationsSent: notificationsSent,
        checkedAt: new Date().toISOString()
      }
    });

  } catch (error) {
    console.error('❌ Error in check-reminders:', error);
    res.status(500).json({ 
      error: 'Internal server error',
      details: error.message 
    });
  }
};

// Function to send FCM notifications
async function sendNotification(order, type) {
  try {
    // Get device tokens from Firestore
    const db = admin.firestore();
    const devicesSnapshot = await db.collection('devices').get();
    
    if (devicesSnapshot.empty) {
      console.log('No devices registered for notifications');
      return;
    }

    const messages = [];
    
    devicesSnapshot.forEach(deviceDoc => {
      const device = deviceDoc.data();
      
      let title, body;
      
      if (type === 'due_now') {
        title = '🚗 DELIVERY DUE NOW!';
        body = `Time to deliver ${order.products} to ${order.customerName}`;
      } else {
        title = '⏰ DELIVERY IN 15 MIN!';
        body = `Coming up: ${order.customerName} - ${order.products}`;
      }

      const message = {
        notification: {
          title: title,
          body: body
        },
        data: {
          orderId: orderDoc.id,
          customerName: order.customerName,
          type: type,
          click_action: 'FLUTTER_NOTIFICATION_CLICK'
        },
        android: {
          notification: {
            sound: 'default',
            priority: 'high'
          }
        },
        apns: {
          payload: {
            aps: {
              sound: 'default',
              badge: 1
            }
          }
        },
        token: device.token
      };

      messages.push(message);
    });

    // Send all messages
    const sendPromises = messages.map(msg => 
      admin.messaging().send(msg).catch(error => {
        console.error('Failed to send notification:', error);
        return null;
      })
    );

    const results = await Promise.all(sendPromises);
    const successfulSends = results.filter(result => result !== null).length;
    
    console.log(`📤 Successfully sent ${successfulSends}/${messages.length} notifications`);

  } catch (error) {
    console.error('Error sending notification:', error);
    throw error;
  }
}