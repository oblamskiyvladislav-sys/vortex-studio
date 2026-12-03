
const orderForm = document.getElementById("orderForm");
const formMessage = document.getElementById("formMessage");

const menuToggle = document.getElementById("menuToggle");
const navigation = document.getElementById("navigation");

// Мобільне меню
menuToggle.addEventListener("click", () => {
    navigation.classList.toggle("active");
});

navigation.querySelectorAll("a").forEach(link => {
    link.addEventListener("click", () => {
        navigation.classList.remove("active");
    });
});

// Відправлення заявки
orderForm.addEventListener("submit", async (event) => {
    event.preventDefault();

    const button = orderForm.querySelector("button[type='submit']");

    const order = {
        clientName: document.getElementById("clientName").value.trim(),
        clientContact: document.getElementById("clientContact").value.trim(),
        projectType: document.getElementById("projectType").value,
        clientBudget: document.getElementById("clientBudget").value,
        projectDescription: document.getElementById("projectDescription").value.trim()
    };

    if (!order.clientName || !order.clientContact ||
        !order.projectType || !order.clientBudget) {
        formMessage.textContent = "Заповни всі обов'язкові поля.";
        return;
    }

    button.disabled = true;
    button.textContent = "Надсилання...";
    formMessage.textContent = "";

    try {
        const response = await fetch("/api/order", {
            method: "POST",
            headers: {
                "Content-Type": "application/json"
            },
            body: JSON.stringify(order)
        });

        const result = await response.json();

        if (!response.ok) {
            throw new Error(result.message || "Помилка надсилання");
        }

        formMessage.textContent = "✓ Заявку успішно надіслано!";
        orderForm.reset();

    } catch (error) {
        formMessage.textContent =
            error.message || "Не вдалося надіслати заявку. Спробуй ще раз.";
    } finally {
        button.disabled = false;
        button.textContent = "Надіслати заявку ↗";
    }
});

