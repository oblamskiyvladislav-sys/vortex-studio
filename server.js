
const express = require("express");
const dotenv = require("dotenv");
const path = require("path");
const fs = require("fs/promises");
const crypto = require("crypto");

dotenv.config();

const app = express();

const PORT = Number(process.env.PORT) || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
const SESSION_SECRET = process.env.SESSION_SECRET;

const DATA_DIR = path.join(__dirname, "data");
const ORDERS_FILE = path.join(DATA_DIR, "orders.json");
const PUBLIC_DIR = path.join(__dirname, "public");

const SESSION_DURATION = 8 * 60 * 60 * 1000;

const VALID_STATUSES = [
    "Нова",
    "У роботі",
    "Завершена"
];

// ======================================
// ПЕРЕВІРКА НАЛАШТУВАНЬ
// ======================================

if (!ADMIN_PASSWORD || !SESSION_SECRET) {
    console.error(
        "ПОМИЛКА: У файлі .env відсутні ADMIN_PASSWORD або SESSION_SECRET."
    );

    process.exit(1);
}

if (SESSION_SECRET.length < 32) {
    console.error(
        "ПОМИЛКА: SESSION_SECRET повинен містити щонайменше 32 символи."
    );

    process.exit(1);
}

// ======================================
// НАЛАШТУВАННЯ EXPRESS
// ======================================

app.disable("x-powered-by");

app.use(express.json({
    limit: "20kb"
}));

app.use(express.urlencoded({
    extended: false,
    limit: "20kb"
}));

// ======================================
// ОБМЕЖЕННЯ ЗАПИТІВ
// ======================================

const rateLimits = new Map();

function rateLimit({
    windowMs = 60000,
    max = 30
} = {}) {
    return (req, res, next) => {
        const key = req.ip || "unknown";
        const now = Date.now();

        let record = rateLimits.get(key);

        if (!record || now - record.start > windowMs) {
            record = {
                start: now,
                count: 0
            };
        }

        record.count++;
        rateLimits.set(key, record);

        if (record.count > max) {
            return res.status(429).json({
                message: "Забагато запитів. Спробуйте пізніше."
            });
        }

        next();
    };
}

// Очищення старих записів лімітера
setInterval(() => {
    const now = Date.now();

    for (const [key, record] of rateLimits.entries()) {
        if (now - record.start > 10 * 60 * 1000) {
            rateLimits.delete(key);
        }
    }
}, 5 * 60 * 1000).unref();

// ======================================
// БАЗА ДАНИХ ЗАЯВОК
// ======================================

let orders = [];
let databaseReady = false;

let saveQueue = Promise.resolve();

async function initializeDatabase() {
    await fs.mkdir(DATA_DIR, {
        recursive: true
    });

    try {
        const content = await fs.readFile(
            ORDERS_FILE,
            "utf8"
        );

        const parsed = JSON.parse(content);

        if (!Array.isArray(parsed)) {
            throw new Error("Файл orders.json повинен містити масив.");
        }

        orders = parsed;

    } catch (error) {
        if (error.code === "ENOENT") {
            orders = [];

            await fs.writeFile(
                ORDERS_FILE,
                JSON.stringify(orders, null, 2),
                "utf8"
            );
        } else {
            throw error;
        }
    }

    databaseReady = true;

    console.log(`Завантажено заявок: ${orders.length}`);
}

function saveOrders() {
    const snapshot = JSON.stringify(orders, null, 2);

    saveQueue = saveQueue.then(async () => {
        await fs.writeFile(
            ORDERS_FILE,
            snapshot,
            "utf8"
        );
    });

    return saveQueue;
}

app.use(async (req, res, next) => {
    if (!databaseReady) {
        return res.status(503).json({
            message: "База даних ще запускається."
        });
    }

    next();
});

// ======================================
// СЕСІЇ АДМІНІСТРАТОРА
// ======================================

const sessions = new Map();

function createSession() {
    const token = crypto.randomBytes(32).toString("hex");

    sessions.set(token, {
        expiresAt: Date.now() + SESSION_DURATION
    });

    return token;
}

function getCookie(req, name) {
    const cookieHeader = req.headers.cookie;

    if (!cookieHeader) {
        return null;
    }

    const cookies = cookieHeader.split(";");

    for (const cookie of cookies) {
        const parts = cookie.trim().split("=");

        if (parts.shift() === name) {
            return decodeURIComponent(parts.join("="));
        }
    }

    return null;
}

function setSessionCookie(res, token) {
    res.cookie("vortex_admin_session", token, {
        httpOnly: true,
        secure: process.env.NODE_ENV === "production",
        sameSite: "strict",
        path: "/",
        maxAge: SESSION_DURATION
    });
}

function clearSessionCookie(res) {
    res.clearCookie("vortex_admin_session", {
        httpOnly: true,
        secure: process.env.NODE_ENV === "production",
        sameSite: "strict",
        path: "/"
    });
}

function requireAdmin(req, res, next) {
    const token = getCookie(
        req,
        "vortex_admin_session"
    );

    if (!token) {
        return res.status(401).json({
            message: "Необхідно увійти в систему."
        });
    }

    const session = sessions.get(token);

    if (!session || session.expiresAt < Date.now()) {
        sessions.delete(token);

        clearSessionCookie(res);

        return res.status(401).json({
            message: "Сесія завершилася. Увійдіть повторно."
        });
    }

    next();
}

// ======================================
// TELEGRAM
// ======================================

async function sendTelegramMessage(message) {
    const botToken = process.env.BOT_TOKEN;
    const chatId = process.env.CHAT_ID;

    if (!botToken || !chatId) {
        console.log(
            "Telegram не налаштовано. Повідомлення не відправлено."
        );

        return;
    }

    const response = await fetch(
        `https://api.telegram.org/bot${botToken}/sendMessage`,
        {
            method: "POST",

            headers: {
                "Content-Type": "application/json"
            },

            body: JSON.stringify({
                chat_id: chatId,
                text: message
            }),

            signal: AbortSignal.timeout(10000)
        }
    );

    const result = await response.json();

    if (!response.ok || !result.ok) {
        throw new Error(
            result.description || "Помилка Telegram API."
        );
    }
}

// ======================================
// АВТОРИЗАЦІЯ АДМІНІСТРАТОРА
// ======================================

app.post(
    "/api/admin/login",
    rateLimit({
        windowMs: 15 * 60 * 1000,
        max: 10
    }),
    (req, res) => {
        const { password } = req.body;

        if (typeof password !== "string") {
            return res.status(400).json({
                message: "Введіть пароль."
            });
        }

        const submittedPassword = Buffer.from(password);
        const correctPassword = Buffer.from(ADMIN_PASSWORD);

        const passwordMatches =
            submittedPassword.length === correctPassword.length &&
            crypto.timingSafeEqual(
                submittedPassword,
                correctPassword
            );

        if (!passwordMatches) {
            return res.status(401).json({
                message: "Неправильний пароль."
            });
        }

        const token = createSession();

        setSessionCookie(res, token);

        res.json({
            message: "Авторизація успішна."
        });
    }
);

// ======================================
// ПЕРЕВІРКА АВТОРИЗАЦІЇ
// ======================================

app.get(
    "/api/admin/check",
    requireAdmin,
    (req, res) => {
        res.json({
            authenticated: true
        });
    }
);

// ======================================
// ОТРИМАННЯ ЗАЯВОК
// ======================================

app.get(
    "/api/admin/orders",
    requireAdmin,
    (req, res) => {
        res.json({
            orders
        });
    }
);

// ======================================
// ЗМІНА СТАТУСУ ЗАЯВКИ
// ======================================

app.patch(
    "/api/admin/orders/:id/status",
    requireAdmin,
    async (req, res) => {
        const id = req.params.id;
        const status = req.body.status;

        if (!VALID_STATUSES.includes(status)) {
            return res.status(400).json({
                message: "Недопустимий статус заявки."
            });
        }

        const order = orders.find(
            item => String(item.id) === String(id)
        );

        if (!order) {
            return res.status(404).json({
                message: "Заявку не знайдено."
            });
        }

        order.status = status;
        order.updatedAt = new Date().toISOString();

        try {
            await saveOrders();

            res.json({
                message: "Статус змінено.",
                order
            });

        } catch (error) {
            console.error(error);

            res.status(500).json({
                message: "Не вдалося зберегти статус."
            });
        }
    }
);

// ======================================
// ВИДАЛЕННЯ ЗАЯВКИ
// ======================================

app.delete(
    "/api/admin/orders/:id",
    requireAdmin,
    async (req, res) => {
        const id = req.params.id;

        const index = orders.findIndex(
            item => String(item.id) === String(id)
        );

        if (index === -1) {
            return res.status(404).json({
                message: "Заявку не знайдено."
            });
        }

        orders.splice(index, 1);

        try {
            await saveOrders();

            res.json({
                message: "Заявку видалено."
            });

        } catch (error) {
            console.error(error);

            res.status(500).json({
                message: "Не вдалося видалити заявку."
            });
        }
    }
);

// ======================================
// ВИХІД АДМІНІСТРАТОРА
// ======================================

app.post(
    "/api/admin/logout",
    requireAdmin,
    (req, res) => {
        const token = getCookie(
            req,
            "vortex_admin_session"
        );

        sessions.delete(token);

        clearSessionCookie(res);

        res.json({
            message: "Ви вийшли із системи."
        });
    }
);

// ======================================
// ПРИЙОМ ЗАЯВОК VORTEX STUDIO
// ======================================

app.post(
    "/api/order",
    rateLimit({
        windowMs: 60 * 1000,
        max: 5
    }),
    async (req, res) => {
        const {
            clientName,
            clientContact,
            projectType,
            clientBudget,
            projectDescription
        } = req.body;

        if (
            typeof clientName !== "string" ||
            typeof clientContact !== "string" ||
            typeof projectType !== "string" ||
            typeof clientBudget !== "string"
        ) {
            return res.status(400).json({
                message: "Некоректні дані заявки."
            });
        }

        const name = clientName.trim();
        const contact = clientContact.trim();
        const project = projectType.trim();
        const budget = clientBudget.trim();

        const description =
            typeof projectDescription === "string"
                ? projectDescription.trim()
                : "";

        if (
            !name ||
            !contact ||
            !project ||
            !budget
        ) {
            return res.status(400).json({
                message: "Заповніть усі обов'язкові поля."
            });
        }

        if (
            name.length > 100 ||
            contact.length > 100 ||
            project.length > 150 ||
            budget.length > 100 ||
            description.length > 3000
        ) {
            return res.status(400).json({
                message: "Перевищено допустиму довжину поля."
            });
        }

        const order = {
            id: crypto.randomUUID(),

            source: "VORTEX Studio",

            clientName: name,
            clientContact: contact,

            projectType: project,
            car: "",

            clientBudget: budget,
            projectDescription: description,

            status: "Нова",

            createdAt: new Date().toISOString()
        };

        orders.unshift(order);

        try {
            await saveOrders();

        } catch (error) {
            console.error(error);

            orders = orders.filter(
                item => item.id !== order.id
            );

            return res.status(500).json({
                message: "Не вдалося зберегти заявку."
            });
        }

        const telegramMessage = [
            "🔔 НОВА ЗАЯВКА — VORTEX Studio",
            "",
            `🆔 ID: ${order.id}`,
            `👤 Клієнт: ${order.clientName}`,
            `📞 Контакт: ${order.clientContact}`,
            `💼 Проєкт: ${order.projectType}`,
            `💰 Бюджет: ${order.clientBudget}`,
            `📝 Опис: ${order.projectDescription || "Не вказано"}`,
            "",
            `📅 Дата: ${new Date(order.createdAt).toLocaleString("uk-UA")}`
        ].join("\n");

        try {
            await sendTelegramMessage(telegramMessage);

        } catch (error) {
            console.error(
                "Помилка відправки Telegram:",
                error.message
            );
        }

        res.status(201).json({
            message: "Заявку успішно відправлено.",
            orderId: order.id
        });
    }
);

// ======================================
// СТАТИЧНІ ФАЙЛИ VORTEX STUDIO
// ======================================

app.use(
    express.static(PUBLIC_DIR, {
        index: "index.html"
    })
);

// ======================================
// 404
// ======================================

app.use((req, res) => {
    if (req.path.startsWith("/api/")) {
        return res.status(404).json({
            message: "API маршрут не знайдено."
        });
    }

    res.status(404).send("Сторінку не знайдено.");
});

// ======================================
// ОБРОБКА ПОМИЛОК
// ======================================

app.use((error, req, res, next) => {
    console.error(error);

    if (res.headersSent) {
        return next(error);
    }

    res.status(500).json({
        message: "Внутрішня помилка сервера."
    });
});

// ======================================
// ЗАПУСК СЕРВЕРА
// ======================================

initializeDatabase()
    .then(() => {
        app.listen(PORT, () => {
            console.log("");
            console.log("=================================");
            console.log("       VORTEX STUDIO");
            console.log("=================================");
            console.log(`Сервер запущено: http://localhost:${PORT}`);
            console.log(`Адмін-панель: http://localhost:${PORT}/admin.html`);
            console.log("=================================");
            console.log("");
        });
    })
    .catch(error => {
        console.error(
            "Не вдалося запустити сервер:",
            error
        );

        process.exit(1);
    });
