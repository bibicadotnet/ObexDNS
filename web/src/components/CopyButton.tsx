import React, { useState } from "react";
import { Tooltip } from "@blueprintjs/core";
import { Check, Copy } from "lucide-react";
import { useTranslation } from "react-i18next";

export interface CopyButtonProps {
  value: string;
  onCopy?: (value: string) => void;
  className?: string;
  size?: number;
}

export const CopyButton: React.FC<CopyButtonProps> = ({
  value,
  onCopy,
  className = "inline-flex items-center justify-center p-1 rounded hover:bg-gray-200/70 text-gray-500 hover:text-blue-600 transition-colors cursor-pointer shrink-0",
  size = 13,
}) => {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);

  const handleCopy = (e: React.MouseEvent) => {
    e.stopPropagation();
    navigator.clipboard.writeText(value);
    setCopied(true);
    onCopy?.(value);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <Tooltip content={t("common.copy", "Copy")} placement="top">
      <button
        type="button"
        onClick={handleCopy}
        aria-label={t("common.copy", "Copy")}
        className={className}
      >
        {copied ? <Check size={size} className="text-green-600" /> : <Copy size={size} />}
      </button>
    </Tooltip>
  );
};
