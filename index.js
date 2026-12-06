const { Client, GatewayIntentBits, Events } = require("discord.js");
const { joinVoiceChannel, VoiceConnectionStatus, entersState } = require("@discordjs/voice");
const Database = require("better-sqlite3");
const path = require("path");

const {
    TOKEN,
    GUILD_ID,
    CHANNEL_ID,
    JAIL_ROLE_ID,
    JAIL_LOG_CHANNEL_ID,
    DB_PATH = path.join(__dirname, "roles.db")
} = process.env;

if (!TOKEN || !GUILD_ID || !CHANNEL_ID || !JAIL_ROLE_ID || !JAIL_LOG_CHANNEL_ID) {
    console.error("❌ Thiếu Railway Variables.");
    process.exit(1);
}

const db = new Database(DB_PATH);
db.pragma("journal_mode = WAL");

db.exec(`
    CREATE TABLE IF NOT EXISTS saved_roles (
        guild_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        role_ids TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (guild_id, user_id)
    );
    CREATE TABLE IF NOT EXISTS jail_notifications (
        guild_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (guild_id, user_id)
    );
`);

const client = new Client({
    intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMembers,
        GatewayIntentBits.GuildVoiceStates
    ]
});

let connection = null;
let reconnectTimer = null;
let isReconnecting = false;

function joinRoom() {
    clearTimeout(reconnectTimer);
    const guild = client.guilds.cache.get(GUILD_ID);
    const channel = guild?.channels.cache.get(CHANNEL_ID);

    if (!guild) return console.log("❌ Không tìm thấy server.");
    if (!channel) return console.log("❌ Không tìm thấy phòng thoại.");
    if (!channel.isVoiceBased()) return console.log("❌ CHANNEL_ID không phải phòng thoại.");

    connection?.destroy();
    connection = joinVoiceChannel({
        channelId: channel.id,
        guildId: guild.id,
        adapterCreator: guild.voiceAdapterCreator,
        selfDeaf: true,
        selfMute: false
    });

    console.log(`🎧 Đã vào phòng thoại: ${channel.name}`);

    connection.on(VoiceConnectionStatus.Ready, () => {
        isReconnecting = false;
        console.log("✅ Voice đã sẵn sàng.");
    });

    connection.on(VoiceConnectionStatus.Disconnected, async () => {
        if (isReconnecting) return;
        isReconnecting = true;
        console.log("⚠️ Mất kết nối voice.");

        try {
            await Promise.race([
                entersState(connection, VoiceConnectionStatus.Signalling, 5000),
                entersState(connection, VoiceConnectionStatus.Connecting, 5000)
            ]);
            isReconnecting = false;
            console.log("🔄 Voice đang tự kết nối lại...");
        } catch {
            reconnectTimer = setTimeout(() => {
                isReconnecting = false;
                console.log("🔄 Đang kết nối lại voice...");
                joinRoom();
            }, 5000);
        }
    });
}

function getManageableRoles(member, botPosition) {
    return member.roles.cache.filter(
        r => r.id !== member.guild.id && r.id !== JAIL_ROLE_ID && !r.managed && r.position < botPosition
    );
}

function saveRoleIds(guildId, userId, userTag, roleIds) {
    db.prepare(`
        INSERT INTO saved_roles (guild_id, user_id, role_ids, created_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(guild_id, user_id) DO UPDATE SET
            role_ids = excluded.role_ids,
            created_at = excluded.created_at
    `).run(guildId, userId, JSON.stringify(roleIds), Date.now());
    console.log(`💾 Đã lưu ${roleIds.length} role của ${userTag}.`);
}

async function restoreRoles(member) {
    const row = db.prepare("SELECT role_ids FROM saved_roles WHERE guild_id = ? AND user_id = ?")
        .get(member.guild.id, member.id);
    if (!row) return console.log(`ℹ️ Không có role đã lưu cho ${member.user.tag}.`);

    let roleIds;
    try {
        roleIds = JSON.parse(row.role_ids);
        if (!Array.isArray(roleIds)) throw new Error();
    } catch {
        return console.error("❌ Dữ liệu role bị lỗi.");
    }

    const botPosition = member.guild.members.me?.roles.highest.position;
    if (botPosition == null) return console.error("❌ Không lấy được thông tin role của bot.");

    const validRoles = roleIds.filter(id => {
        const r = member.guild.roles.cache.get(id);
        return r && !r.managed && r.position < botPosition;
    });

    if (!validRoles.length) {
        db.prepare("DELETE FROM saved_roles WHERE guild_id = ? AND user_id = ?").run(member.guild.id, member.id);
        return console.log(`⚠️ Không có role hợp lệ để khôi phục cho ${member.user.tag}.`);
    }

    try {
        await member.roles.add(validRoles, "TB ManagerBot: khôi phục role sau khi hết Tù");
        db.prepare("DELETE FROM saved_roles WHERE guild_id = ? AND user_id = ?").run(member.guild.id, member.id);
        console.log(`♻️ Đã khôi phục ${validRoles.length} role cho ${member.user.tag}.`);
    } catch (error) {
        console.error("❌ Lỗi khôi phục role:", error.message);
    }
}

function markJailNotification(member) {
    const res = db.prepare("INSERT OR IGNORE INTO jail_notifications (guild_id, user_id, created_at) VALUES (?, ?, ?)")
        .run(member.guild.id, member.id, Date.now());
    return res.changes === 1;
}

function clearJailNotification(member) {
    db.prepare("DELETE FROM jail_notifications WHERE guild_id = ? AND user_id = ?").run(member.guild.id, member.id);
}

async function sendJailNotification(member) {
    if (!markJailNotification(member)) {
        return console.log(`⚠️ Bỏ qua thông báo Tù trùng cho ${member.user.tag}.`);
    }

    const channel = member.guild.channels.cache.get(JAIL_LOG_CHANNEL_ID);
    if (!channel || !channel.isTextBased()) {
        clearJailNotification(member);
        return console.log("❌ Kênh thông báo Tù không hợp lệ.");
    }

    try {
        await channel.send(
`╔══════════════════════╗
   📢 **THÔNG BÁO**   
╚══════════════════════╝

🚨 **${member} đã bị cấm và vào tù!** 🚨

🔒 **Trạng thái:** Đang chấp hành hình phạt
⏳ Hãy chờ hết thời gian phạt để được **ra tù!**

╰┈➤ 🔔 Vui lòng tuân thủ nội quy máy chủ.`
        );
        console.log(`📢 Đã thông báo Tù cho ${member.user.tag}.`);
    } catch (error) {
        clearJailNotification(member);
        console.error("❌ Lỗi gửi thông báo:", error.message);
    }
}

client.on(Events.GuildMemberUpdate, async (oldMember, newMember) => {
    const oldJail = oldMember.roles.cache.has(JAIL_ROLE_ID);
    const newJail = newMember.roles.cache.has(JAIL_ROLE_ID);

    console.log(`🔎 guildMemberUpdate | PID=${process.pid} | ${newMember.user.tag} | oldJail=${oldJail} | newJail=${newJail}`);

    if (!oldJail && newJail) {
        console.log(`🔒 ${newMember.user.tag} đã vào Tù.`);
        const botPosition = newMember.guild.members.me?.roles.highest.position;
        if (botPosition == null) return console.error("❌ Không lấy được thông tin role của bot.");

        const rolesToRemove = getManageableRoles(newMember, botPosition);
        const roleIds = rolesToRemove.map(r => r.id);

        if (roleIds.length) {
            saveRoleIds(newMember.guild.id, newMember.id, newMember.user.tag, roleIds);
            try {
                await newMember.roles.remove(rolesToRemove, "TB ManagerBot: đưa thành viên vào Tù");
                console.log(`🔒 Đã xóa ${rolesToRemove.size} role của ${newMember.user.tag}.`);
            } catch (error) {
                console.error("❌ Lỗi xóa role:", error.message);
            }
        }

        await sendJailNotification(newMember);
    }

    if (oldJail && !newJail) {
        console.log(`🔓 ${newMember.user.tag} đã hết Tù.`);
        clearJailNotification(newMember);
        await restoreRoles(newMember);
    }
});

client.once(Events.ClientReady, () => {
    console.log("================================");
    console.log(`🤖 Bot: ${client.user.tag}`);
    console.log("🤖 TB ManagerBot đã online.");
    console.log(`🆔 PID: ${process.pid}`);
    console.log(`🏠 GUILD_ID: ${GUILD_ID}`);
    console.log(`🎧 CHANNEL_ID: ${CHANNEL_ID}`);
    console.log(`🔒 JAIL_ROLE_ID: ${JAIL_ROLE_ID}`);
    console.log(`📢 JAIL_LOG_CHANNEL_ID: ${JAIL_LOG_CHANNEL_ID}`);
    console.log("================================");
    joinRoom();
});

client.on(Events.Error, err => console.error("❌ Discord Error:", err));
process.on("unhandledRejection", err => console.error("❌ Unhandled Rejection:", err));
process.on("uncaughtException", err => console.error("❌ Uncaught Exception:", err));

client.login(TOKEN);
