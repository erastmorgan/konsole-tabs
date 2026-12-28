/* Stands for the agent in the tests: the look of its screen, an input field, and it works after "~". */
#include <stdio.h>
#include <string.h>
#include <termios.h>
#include <unistd.h>

int main(void) {
    char typed[200] = "", c;
    int working = 0;
    struct termios t;
    tcgetattr(0, &t);
    cfmakeraw(&t);
    tcsetattr(0, TCSANOW, &t);
    for (;;) {
        printf("\033[H\033[2J❯ прошлый вопрос\r\n\r\n● Ответ, см. https://example.org/a\r\n\r\n  ⎿  мелкая подпись\r\n"
               "   12 + добавлено\r\n   13 - удалено\r\n\r\n");
        for (int i = 0; i < 40; i++) printf("─");
        printf("\r\n❯\302\240%s\r\n", typed);
        for (int i = 0; i < 40; i++) printf("─");
        printf("\r\n  ⏵⏵ auto mode on (shift+tab to cycle)%s · ← 2 agents\r\n", working ? " · esc to interrupt" : "");
        fflush(stdout);
        if (read(0, &c, 1) != 1) pause();
        size_t n = strlen(typed);
        if (c == 27) { read(0, &c, 1); read(0, &c, 1); }   /* an arrow */
        else if (c == '~') working = !working;
        else if (c == 127) { if (n) typed[n - 1] = 0; }
        else if (c == '\r') typed[0] = 0;
        else if (c >= ' ' && n < sizeof typed - 1) { typed[n] = c; typed[n + 1] = 0; }
    }
}
