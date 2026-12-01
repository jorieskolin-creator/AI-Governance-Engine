const exclusiveQuestionChoices = new Set(["UNKNOWN", "NONE_OF_THE_ABOVE"]);

export function applyQuestionCheckboxChoice(changed, choices) {
  if (!changed.checked) return;
  for (const choice of choices) {
    if (choice !== changed && (exclusiveQuestionChoices.has(changed.value) || exclusiveQuestionChoices.has(choice.value))) {
      choice.checked = false;
    }
  }
}
