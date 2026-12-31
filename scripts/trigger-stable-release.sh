#!/usr/bin/env bash
#
# VSCodium Stable 版本手动触发脚本
# 用于通过 gh CLI 触发完整的构建和发布流程
#
# 使用方法:
#   ./scripts/trigger-stable-release.sh [选项]
#
# 选项:
#   --dispatch      使用 repository_dispatch 触发（推荐，模拟 spearhead 行为）
#   --workflow      使用 workflow_dispatch 分别触发各平台
#   --generate      仅生成 assets，不发布到 Release
#   --force         强制更新版本信息
#   --platform      指定平台 (macos|linux|windows|all)，默认 all
#   --workflow-ref  VSCodium 工作流分支，默认当前分支
#   --source-branch    zhanlu-code 仓库分支，默认 develop（workflow_dispatch / repository_dispatch）
#   --zhanlu-core-ref 根目录布局下单独指定内核分支或 commit；SOURCE_SUBDIR 布局下内核与构建树同源，只能留空或等于 --source-branch # zhanlu_change
#   --bundle-codex-runtime 是否打包 Codex CLI runtime，0 或 1，默认 0
#   --release-kind     auto, formal or development (default auto; derived from public version) # zhanlu_change
#   --release-version  指定要发布的 release/tag；默认自动解析一次并传给所有 workflow
#   --dry-run       仅显示将要执行的命令，不实际执行
#   --help          显示帮助信息

set -e

# 默认值
TRIGGER_MODE="dispatch"
GENERATE_ONLY=false
PUBLISH_NPM=false
FORCE_VERSION=false
PLATFORM="all"
DRY_RUN=false
# zhanlu-code 分支（与 workflow_dispatch input source_branch / repository_dispatch client_payload 一致）
SOURCE_BRANCH="develop"
# zhanlu_change start - delivery profile release pin shared by all platform workflows
DELIVERY_PROFILE="${ZHANLU_DELIVERY_PROFILE:-default}"
ZHANLU_DELIVERY_SOURCE_COMMIT="${ZHANLU_DELIVERY_SOURCE_COMMIT:-}"
ZHANLU_DELIVERY_PROFILE_DIGEST="${ZHANLU_DELIVERY_PROFILE_DIGEST:-}"
ZHANLU_DELIVERY_ASSETS_REPOSITORY="${ZHANLU_DELIVERY_ASSETS_REPOSITORY:-}"
# workflow_dispatch must read the workflow definition from the wrapper ref that
# contains the delivery-profile implementation. Defaults are resolved after the
# GitHub repository is known. # zhanlu_change
WORKFLOW_REF="${WORKFLOW_REF:-}"
# zhanlu_change end
# 内核分支 / tag / commit；为空时由源码侧决定（SOURCE_SUBDIR 布局下为同一源码 commit） # zhanlu_change
ZHANLU_CORE_REF=""
ZHANLU_BUNDLE_CODEX_RUNTIME="${ZHANLU_BUNDLE_CODEX_RUNTIME:-0}" # zhanlu_change
# Release 版本：为空时触发前只解析一次，随后传给所有 workflow
RELEASE_VERSION="${RELEASE_VERSION:-}"
# 内部 VS Code 兼容版本的 4 位补丁号；为空时 zhanlu-code 会从 RELEASE_VERSION 派生
VERSION_TIME_PATCH="${VERSION_TIME_PATCH:-${BUILD_PATCH:-}}"
REQUEST_ID=""
OUTPUT_FORMAT="text"
COMPUTER_USE_REF=""
COMPANION_VERSION=""
OFFICE_COMPONENT_VERSION=""
NPM_TAG="latest"
PRIVATE_SOURCE_REPOSITORY="${PRIVATE_SOURCE_REPOSITORY:-}"
COMPANION_REPOSITORY="${COMPANION_REPOSITORY:-}"
COMPUTER_USE_COMMIT="${ZHANLU_COMPUTER_USE_COMMIT:-}"
# zhanlu_change start - release kind selects the npm channel explicitly
RELEASE_KIND="auto"
# zhanlu_change end

# 颜色输出
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m' # No Color

print_info() {
    echo -e "${BLUE}[INFO]${NC} $1"
}

print_success() {
    echo -e "${GREEN}[SUCCESS]${NC} $1"
}

print_warning() {
    echo -e "${YELLOW}[WARNING]${NC} $1"
}

print_error() {
    echo -e "${RED}[ERROR]${NC} $1"
}

show_help() {
    cat << EOF
VSCodium Stable 版本手动触发脚本

使用方法:
  ./scripts/trigger-stable-release.sh [选项]

选项:
  --dispatch      使用 repository_dispatch 触发（推荐，模拟 spearhead 行为）
  --workflow      使用 workflow_dispatch 分别触发各平台
  --generate      仅生成 assets，不发布到 Release
  --force         强制更新版本信息
  --platform      指定平台 (macos|linux|windows|all)，默认 all
  --workflow-ref  VSCodium 工作流分支，默认当前分支
  --source-branch    zhanlu-code 分支，默认 develop
  --delivery-profile 定向交付 Profile，默认 default
  --zhanlu-core-ref 根目录布局下单独指定内核分支或 commit；SOURCE_SUBDIR 布局下只能留空或等于 --source-branch
  --bundle-codex-runtime 是否打包 Codex CLI runtime，0 或 1，默认 0
  --release-version  指定要发布的 release/tag；默认自动解析一次并传给所有 workflow
  --version-time-patch 指定内部 VS Code 兼容版本的 4 位补丁号（可用 VERSION_TIME_PATCH 环境变量）
  --request-id     门户请求 UUID；写入 workflow run-name
  --output         text 或 json；json 输出固定 schema v1
  --dry-run       仅显示将要执行的命令，不实际执行
  --publish-npm   联合发布全部原生平台包和主包；默认不发布 npm
  --no-npm        禁止全部 npm 写入
  --npm-tag       latest 或 ci1232（测试预发布）
  --computer-use-ref 指定私有 companion 源码 Ref
  --companion-version 指定 companion 制品版本，留空使用 Release 版本
  --office-component-version 指定 Office 制品的独立 X.Y.Z 版本
  --computer-use-commit 固定 companion 的完整 SHA
  --help          显示帮助信息

环境变量:
  ZL_BUILD_MOBILE 1 构建 iOS 和 Android 安装包并上传到草稿 Release，0 不构建；默认仅随全平台默认品牌发布构建

示例:
  # 使用 repository_dispatch 触发所有平台构建和发布
  ./scripts/trigger-stable-release.sh --dispatch

  # 仅触发 macOS 构建
  ./scripts/trigger-stable-release.sh --workflow --platform macos

  # 生成 assets 但不发布（用于测试）
  ./scripts/trigger-stable-release.sh --workflow --generate --platform all

  # 预览命令但不执行
  ./scripts/trigger-stable-release.sh --dispatch --dry-run

  # 使用 zhanlu-code 的 master 分支构建
  ./scripts/trigger-stable-release.sh --workflow --source-branch master --platform all

  # 使用指定源码分支和版本构建
  ./scripts/trigger-stable-release.sh --workflow --source-branch develop --platform all --release-version 1.0.1

  # 使用公开版本 1.0.1，同时指定内部 VS Code 兼容版本补丁号 2827
  VERSION_TIME_PATCH=2827 ./scripts/trigger-stable-release.sh --workflow --platform all --release-version 1.0.1

  # 根目录布局：构建树与内核来自不同仓库时单独指定内核分支
  ./scripts/trigger-stable-release.sh --workflow --source-branch develop --zhanlu-core-ref develop --platform all

  # 使用已创建的 release/tag 构建并上传到同一个 Release
  ./scripts/trigger-stable-release.sh --workflow --release-version 1.126.05564 --platform all

注意事项:
  1. 需要先安装并登录 gh CLI: gh auth login
  2. repository_dispatch 模式会同时触发所有平台，无法指定单个平台
  3. --generate 模式下 assets 会上传为 workflow artifacts，不会发布到 Release
EOF
}

# 解析参数
while [[ $# -gt 0 ]]; do
    case $1 in
        --dispatch)
            TRIGGER_MODE="dispatch"
            shift
            ;;
        --workflow)
            TRIGGER_MODE="workflow"
            shift
            ;;
        --generate)
            GENERATE_ONLY=true
            shift
            ;;
        --no-npm)
            PUBLISH_NPM=false; shift ;;
        --computer-use-commit)
            COMPUTER_USE_COMMIT="$2"; shift 2 ;;
        # zhanlu_change start - explicit optional companion and joint publication controls
        --publish-npm)
            PUBLISH_NPM=true; shift ;;
        --companion-version)
            COMPANION_VERSION="${2:?missing companion version}"; shift 2 ;;
        --office-component-version)
            OFFICE_COMPONENT_VERSION="${2:?missing Office component version}"; shift 2 ;;
        --npm-tag)
            NPM_TAG="$2"; shift 2 ;;
        --computer-use-ref)
            COMPUTER_USE_REF="$2"; shift 2 ;;
        --private-source-repository)
            PRIVATE_SOURCE_REPOSITORY="$2"; shift 2 ;;
        --companion-repository)
            COMPANION_REPOSITORY="$2"; shift 2 ;;
        # zhanlu_change end
        --force)
            FORCE_VERSION=true
            shift
            ;;
        --platform)
            PLATFORM="$2"
            shift 2
            ;;
        --source-branch)
            SOURCE_BRANCH="$2"
            shift 2
            ;;
        # zhanlu_change start - select the branch that owns the workflow definition
        --workflow-ref)
            WORKFLOW_REF="$2"
            shift 2
            ;;
        # zhanlu_change end
        --delivery-profile)
            DELIVERY_PROFILE="$2"
            shift 2
            ;;
        --zhanlu-core-ref)
            ZHANLU_CORE_REF="$2"
            shift 2
            ;;
        # zhanlu_change start - accept the retired option until every Build Portal runner stops sending it
        --zhanlu-vs-ref)
            print_warning "--zhanlu-vs-ref 已退役，平台工作流始终构建原生 Agent，忽略: ${2:-}"
            shift 2
            ;;
        --bundle-codex-runtime)
            ZHANLU_BUNDLE_CODEX_RUNTIME="$2"
            shift 2
            ;;
        # zhanlu_change end
# zhanlu_change start - propagate formal/development independently of the version shape
        --release-kind)
            RELEASE_KIND="$2"
            shift 2
            ;;
# zhanlu_change end
        --release-version)
            RELEASE_VERSION="$2"
            shift 2
            ;;
        --version-time-patch)
            VERSION_TIME_PATCH="$2"
            shift 2
            ;;
        --request-id)
            REQUEST_ID="$2"
            shift 2
            ;;
        --output)
            OUTPUT_FORMAT="$2"
            shift 2
            ;;
        --dry-run)
            DRY_RUN=true
            shift
            ;;
        --help|-h)
            show_help
            exit 0
            ;;
        *)
            print_error "未知选项: $1"
            show_help
            exit 1
            ;;
    esac
done

if [[ "${ZHANLU_BUNDLE_CODEX_RUNTIME}" != "0" && "${ZHANLU_BUNDLE_CODEX_RUNTIME}" != "1" ]]; then
    print_error "--bundle-codex-runtime 必须是 0 或 1"
    exit 1
fi
if [[ "${OUTPUT_FORMAT}" != "text" && "${OUTPUT_FORMAT}" != "json" ]]; then
    print_error "--output 必须是 text 或 json"
    exit 1
fi
if [[ "${DELIVERY_PROFILE}" == private ]] && {
    [[ "${GENERATE_ONLY}" != true || "${TRIGGER_MODE}" != workflow || -n "${ZL_BRAND_REQUEST:-}${ZL_BRAND_ASSET_PREFIX:-}" ]] ||
    [[ ! "${ZL_PRIVATE_BRAND_DIGEST:-}" =~ ^[a-f0-9]{64}$ ]];
}; then
    print_error "Private builds require workflow artifacts and a private brand digest"
    exit 1
fi
if [[ -n "${REQUEST_ID}" && ! "${REQUEST_ID}" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$ ]]; then
    print_error "--request-id 格式不正确"
    exit 1
fi

# zhanlu_change start - every fan-out has one stable identity and an explicit package channel
if [[ "${RELEASE_KIND}" != "auto" && "${RELEASE_KIND}" != "formal" && "${RELEASE_KIND}" != "development" ]]; then
    print_error "--release-kind must be auto, formal or development"
    exit 1
fi
if [[ -z "${REQUEST_ID}" ]]; then
    REQUEST_ID="$(python3 -c 'import uuid; print(uuid.uuid4())')"
fi
# zhanlu_change end

# 检查 gh CLI
check_gh_cli() {
    if ! command -v gh &> /dev/null; then
        print_error "gh CLI 未安装，请先安装: https://cli.github.com/"
        exit 1
    fi

    if ! gh auth status &> /dev/null; then
        print_error "gh CLI 未登录，请先执行: gh auth login"
        exit 1
    fi

    print_success "gh CLI 已就绪"
}

# 获取仓库信息
get_repo_info() {
    REPO=$(gh repo view --json nameWithOwner -q .nameWithOwner 2>/dev/null || echo "")
    if [[ -z "$REPO" ]]; then
        print_error "无法获取仓库信息，请确保在正确的仓库目录中"
        exit 1
    fi
    print_info "目标仓库: $REPO"

    # zhanlu_change start - dispatch the workflow definition from the active wrapper branch
    if [[ -z "${WORKFLOW_REF}" ]]; then
        WORKFLOW_REF="$(git branch --show-current 2>/dev/null || true)"
    fi
    if [[ -z "${WORKFLOW_REF}" ]]; then
        WORKFLOW_REF="$(gh repo view "${REPO}" --json defaultBranchRef -q '.defaultBranchRef.name')"
    fi
    print_info "工作流定义 Ref: ${WORKFLOW_REF}"
    # zhanlu_change end
}

# zhanlu_change start - workflow_dispatch accepts branch/tag refs, so pin a neutral immutable request tag
authorize_component_signing_tag() {
    local tag="$1"
    local recipe=".github/workflows/build-platform-components.yml"
    if [[ ! -f "$recipe" ]] || ! grep -Eq '^[[:space:]]*environment:[[:space:]]*office-component-signing[[:space:]]*$' "$recipe"; then
        return 0
    fi
    local branch="${WORKFLOW_REF#refs/heads/}" policies
    local endpoint="repos/${REPO}/environments/office-component-signing/deployment-branch-policies"
    local settings_token="${GITHUB_GIT_TOKEN:-${GH_TOKEN:-${GITHUB_TOKEN:-}}}"
    policies="$(GH_TOKEN="$settings_token" gh api --paginate "${endpoint}?per_page=100")"
    if ! jq -es --arg branch "$branch" 'any(.[] | .branch_policies[]?; .type == "branch" and .name == $branch)' <<<"$policies" >/dev/null; then
        print_error "Workflow branch is not approved for Office component signing: $branch"
        return 1
    fi
    if ! jq -es --arg tag "$tag" 'any(.[] | .branch_policies[]?; .type == "tag" and .name == $tag)' <<<"$policies" >/dev/null; then
        GH_TOKEN="$settings_token" gh api --method POST "$endpoint" -f "name=$tag" -f "type=tag" >/dev/null
    fi
}

pin_workflow_ref() {
    local expected="${RELEASE_WORKFLOW_COMMIT:-}"
    [[ -n "$expected" ]] || return 0
    [[ "$expected" =~ ^[a-f0-9]{40}$ ]] || { print_error "Invalid workflow commit"; return 1; }
    local encoded actual tag object
    encoded="$(jq -rn --arg ref "$WORKFLOW_REF" '$ref|@uri')"
    actual="$(gh api "repos/${REPO}/commits/${encoded}" --jq '.sha')"
    [[ "$actual" == "$expected" ]] || { print_error "Workflow ref moved after confirmation"; return 1; }
    tag="build-request-${REQUEST_ID}"
    if [[ "$DRY_RUN" == true ]]; then WORKFLOW_REF="$tag"; return 0; fi
    if object="$(gh api "repos/${REPO}/git/ref/tags/${tag}" 2>/dev/null)"; then
        [[ "$(jq -r '.object.sha' <<<"$object")" == "$expected" ]] || { print_error "Request tag belongs to another workflow commit"; return 1; }
    elif jq -e '(.status | tostring) == "404" or .message == "Not Found"' <<<"$object" >/dev/null 2>&1; then
        gh api --method POST "repos/${REPO}/git/refs" -f "ref=refs/tags/${tag}" -f "sha=${expected}" >/dev/null || return 1
    else
        print_error "Request tag lookup failed; refusing to mutate references"
        return 1
    fi
    authorize_component_signing_tag "$tag"
    WORKFLOW_REF="$tag"
}
# zhanlu_change end

# zhanlu_change start - resolve once, then reuse release metadata instead of following a moving branch
resolve_delivery_pin() {
    source "./scripts/resolve-release-delivery-profile.sh"
    local metadata_dir
    local metadata=""
    local local_metadata="./.zhanlu/release-delivery.json"
    local local_metadata_matches=false
    local repository_hint="${ZHANLU_DELIVERY_ASSETS_REPOSITORY:-}"
    metadata_dir="$(mktemp -d "${TMPDIR:-/tmp}/zhanlu-release-metadata.XXXXXX")"

    # Workflow-artifact builds do not use a GitHub Release. Resolve and validate
    # the requested Profile directly so stale release metadata in the persistent
    # worker checkout can never affect generate-only dispatches.
    if [[ "${GENERATE_ONLY}" == true ]]; then
        prepare_release_delivery_profile "${SOURCE_BRANCH}" "${DELIVERY_PROFILE}" "${REPO}"
        rm -rf "${metadata_dir}"
        print_info "定向交付 Profile: ${DELIVERY_PROFILE}"
        print_info "zhanlu-code 固定提交: ${ZHANLU_DELIVERY_SOURCE_COMMIT}"
        print_info "Profile 摘要: ${ZHANLU_DELIVERY_PROFILE_DIGEST}"
        print_info "Release 制品仓库: ${ZHANLU_DELIVERY_ASSETS_REPOSITORY}"
        return
    fi

    if [[ -f "${local_metadata}" ]] && \
        [[ "$(jq -r '.releaseVersion // empty' "${local_metadata}")" == "${RELEASE_VERSION}" ]] && \
        [[ "$(jq -r '.deliveryProfile // empty' "${local_metadata}")" == "${DELIVERY_PROFILE}" ]] && \
        [[ "$(jq -r '.sourceRef // empty' "${local_metadata}")" == "${SOURCE_BRANCH}" ]]; then
        local_metadata_matches=true
        repository_hint="$(jq -r '.assetsRepository' "${local_metadata}")"
    fi
    if [[ -z "${repository_hint}" && "${DELIVERY_PROFILE}" == "default" ]]; then
        repository_hint="${REPO}"
    fi

    if [[ -n "${repository_hint}" ]] && gh release download "${RELEASE_VERSION}" \
        --repo "${repository_hint}" \
        --pattern zhanlu-delivery.json \
        --dir "${metadata_dir}" >/dev/null 2>&1; then
        metadata="${metadata_dir}/zhanlu-delivery.json"
    elif [[ "${local_metadata_matches}" == true ]] && \
        [[ "${repository_hint}" == "$(jq -r '.assetsRepository // empty' "${local_metadata}")" ]]; then
        metadata="${local_metadata}"
    fi

    if [[ -n "${metadata}" ]]; then
        local pinned_version pinned_profile pinned_ref pinned_repository
        pinned_version="$(jq -r '.releaseVersion // empty' "${metadata}")"
        pinned_profile="$(jq -r '.deliveryProfile' "${metadata}")"
        pinned_ref="$(jq -r '.sourceRef' "${metadata}")"
        pinned_repository="$(jq -r '.assetsRepository // empty' "${metadata}")"
        if [[ -z "${pinned_repository}" ]]; then
            print_error "Release ${RELEASE_VERSION} 的 zhanlu-delivery.json 缺少 assetsRepository（创建时未设置 ASSETS_REPOSITORY/GITHUB_REPOSITORY）"
            print_error "请修正该 Release 的元数据或改用新的 --release-version 重新创建"
            rm -rf "${metadata_dir}"
            exit 1
        fi
        if [[ -n "${pinned_version}" && "${pinned_version}" != "${RELEASE_VERSION}" ]] || \
            [[ "${pinned_profile}" != "${DELIVERY_PROFILE}" || "${pinned_ref}" != "${SOURCE_BRANCH}" ]]; then
            print_error "Release ${RELEASE_VERSION} 已固定为 profile=${pinned_profile}, sourceRef=${pinned_ref}, repo=${pinned_repository}"
            rm -rf "${metadata_dir}"
            exit 1
        fi
        ZHANLU_DELIVERY_SOURCE_COMMIT="$(jq -r '.sourceCommit' "${metadata}")"
        ZHANLU_DELIVERY_PROFILE_DIGEST="$(jq -r '.profileDigest' "${metadata}")"
        ZHANLU_DELIVERY_ASSETS_REPOSITORY="${pinned_repository}"
        prepare_release_delivery_profile "${SOURCE_BRANCH}" "${DELIVERY_PROFILE}" "${REPO}"
        print_info "复用 Release 中固定的 zhanlu-code commit: ${ZHANLU_DELIVERY_SOURCE_COMMIT}"
    else
        resolve_release_delivery_profile "${SOURCE_BRANCH}" "${DELIVERY_PROFILE}" "${REPO}"
        if gh release download "${RELEASE_VERSION}" \
            --repo "${ZHANLU_DELIVERY_ASSETS_REPOSITORY}" \
            --pattern zhanlu-delivery.json \
            --dir "${metadata_dir}" >/dev/null 2>&1; then
            metadata="${metadata_dir}/zhanlu-delivery.json"
            if [[ "$(jq -r '.deliveryProfile' "${metadata}")" != "${DELIVERY_PROFILE}" || \
                "$(jq -r '.sourceRef' "${metadata}")" != "${SOURCE_BRANCH}" || \
                "$(jq -r '.assetsRepository' "${metadata}")" != "${ZHANLU_DELIVERY_ASSETS_REPOSITORY}" ]]; then
                print_error "Release ${RELEASE_VERSION} 的固定 Profile、source ref 或制品仓库与本次请求不一致"
                rm -rf "${metadata_dir}"
                exit 1
            fi
            ZHANLU_DELIVERY_SOURCE_COMMIT="$(jq -r '.sourceCommit' "${metadata}")"
            ZHANLU_DELIVERY_PROFILE_DIGEST="$(jq -r '.profileDigest' "${metadata}")"
            prepare_release_delivery_profile "${SOURCE_BRANCH}" "${DELIVERY_PROFILE}" "${REPO}"
        fi
    fi
    local canonical_brand="${ZL_BRAND_REQUEST:-}"
    if [[ "${canonical_brand}" == "Zhanlu" ]]; then
        canonical_brand=""
    fi
    if [[ -n "${metadata}" ]] && ! jq -e --arg brand "${canonical_brand}" --arg brandPrefix "${ZL_BRAND_ASSET_PREFIX:-}" '(if (.brandName // "") == "Zhanlu" then "" else (.brandName // "") end) == $brand and (.brandAssetPrefix // "") == $brandPrefix' "${metadata}" >/dev/null; then
        print_error "Release ${RELEASE_VERSION} 已绑定其他品牌或安装包前缀，请使用新版本"
        rm -rf "${metadata_dir}"
        exit 1
    fi
    rm -rf "${metadata_dir}"
    export ZHANLU_DELIVERY_PROFILE="${DELIVERY_PROFILE}"
    export ZHANLU_DELIVERY_SOURCE_COMMIT ZHANLU_DELIVERY_PROFILE_DIGEST ZHANLU_DELIVERY_ASSETS_REPOSITORY
    print_info "定向交付 Profile: ${DELIVERY_PROFILE}"
    print_info "zhanlu-code 固定提交: ${ZHANLU_DELIVERY_SOURCE_COMMIT}"
    print_info "Profile 摘要: ${ZHANLU_DELIVERY_PROFILE_DIGEST}"
    print_info "Release 制品仓库: ${ZHANLU_DELIVERY_ASSETS_REPOSITORY}"
}
# zhanlu_change end

# 执行或显示命令
run_cmd() {
    if [[ "$DRY_RUN" == true ]]; then
        echo -e "${YELLOW}[DRY-RUN]${NC} $*"
    else
        print_info "执行: $*"
        eval "$@"
    fi
}

resolve_release_version() {
    if [[ -z "${RELEASE_VERSION}" ]]; then
        print_info "解析 Release 版本..."
        if [[ -x "./create-release.sh" ]]; then
            RELEASE_VERSION=$(./create-release.sh --print-version)
        else
            RELEASE_VERSION=$(bash ./create-release.sh --print-version)
        fi
    fi

    if [[ ! "${RELEASE_VERSION}" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-insider|-ci1232\.[1-9][0-9]*)?$ ]]; then
        print_error "Release 版本格式不正确: ${RELEASE_VERSION}"
        exit 1
    fi

    if [[ -n "${VERSION_TIME_PATCH}" && ! "${VERSION_TIME_PATCH}" =~ ^[0-9]{1,4}$ ]]; then
        print_error "内部版本补丁号格式不正确: ${VERSION_TIME_PATCH}"
        exit 1
    fi

    # Derive the channel before any release mutation.
    RELEASE_KIND="$(node ./scripts/release-kind.mjs "${RELEASE_VERSION}" "${RELEASE_KIND}")"

    print_info "Release 版本: ${RELEASE_VERSION}"
    if [[ -n "${VERSION_TIME_PATCH}" ]]; then
        print_info "内部版本补丁号: ${VERSION_TIME_PATCH}"
    fi
}

# zhanlu_change start - pre-create the exact draft before concurrent platform uploads
ensure_release_target() {
    if [[ "${GENERATE_ONLY}" == true ]]; then
        return
    fi

    local release_draft="${RELEASE_DRAFT:-true}"
    local wants_draft=true
    case "${release_draft}" in
        false|FALSE|0|no|NO)
            wants_draft=false
            ;;
    esac

    if [[ "${DRY_RUN}" == true ]]; then
        print_info "将确保 Release ${RELEASE_VERSION} 存在且 draft=${wants_draft}"
        return
    fi

    local existing_is_draft
    if existing_is_draft=$(gh release view "${RELEASE_VERSION}" --repo "${ZHANLU_DELIVERY_ASSETS_REPOSITORY}" --json isDraft --jq '.isDraft' 2>/dev/null); then
        if [[ "${wants_draft}" == true && "${existing_is_draft}" != true ]]; then
            print_error "Release ${RELEASE_VERSION} 已正式发布，拒绝在触发构建时自动改回 draft"
            print_error "请指定新的 --release-version，或先显式执行 gh release edit ${RELEASE_VERSION} --repo ${ZHANLU_DELIVERY_ASSETS_REPOSITORY} --draft"
            exit 1
        fi
    else
        print_info "预创建 Release ${RELEASE_VERSION}（draft=${wants_draft}）..."
    fi

    RELEASE_VERSION="${RELEASE_VERSION}" RELEASE_DRAFT="${release_draft}" \
        ZHANLU_DELIVERY_PROFILE="${DELIVERY_PROFILE}" SOURCE_BRANCH="${SOURCE_BRANCH}" \
        ZHANLU_DELIVERY_SOURCE_COMMIT="${ZHANLU_DELIVERY_SOURCE_COMMIT}" \
        ZHANLU_DELIVERY_PROFILE_DIGEST="${ZHANLU_DELIVERY_PROFILE_DIGEST}" \
        ZL_OFFICE_COMPONENT_VERSION="${OFFICE_COMPONENT_VERSION}" \
        ASSETS_REPOSITORY="${ZHANLU_DELIVERY_ASSETS_REPOSITORY}" ./create-release.sh
}
# zhanlu_change end

# 使用 repository_dispatch 触发
# zhanlu_change start - preserve all-platform dispatch while retaining exact run IDs
trigger_dispatch() {
    if [[ "$PLATFORM" != "all" ]]; then
        print_warning "--dispatch selects all platforms; --platform is ignored"
    fi
    PLATFORM="all"
    trigger_workflow
}
# zhanlu_change end

# zhanlu_change start - a full default release also carries the phone apps
# The apps build on their own, so an offline iOS Mac never blocks the desktop installers or npm.
# ZL_BUILD_MOBILE=1 requests them for any platform and brand, 0 leaves them out, and unset keeps the default above.
require_mobile_support() {
    case "${ZL_BUILD_MOBILE:-}" in
        ""|0) return 0 ;;
        1) ;;
        *) print_error "ZL_BUILD_MOBILE 必须是 0 或 1"; return 1 ;;
    esac
    local wants_draft=true
    case "${RELEASE_DRAFT:-true}" in false|FALSE|0|no|NO) wants_draft=false ;; esac
    if [[ "$GENERATE_ONLY" == true || "$wants_draft" != true || "$DELIVERY_PROFILE" != default ||
        -n "${PRIVATE_SOURCE_REPOSITORY}" || ! -f .github/workflows/build-mobile.yml ]]; then
        print_error "移动端构建需要默认配置、草稿 Release 和包含 build-mobile.yml 的工作流分支"
        return 1
    fi
}

trigger_mobile() {
    MOBILE_RUN_JSON="null"
    if [[ "${ZL_BUILD_MOBILE:-}" == 0 ]]; then
        return 0
    fi
    if [[ "${ZL_BUILD_MOBILE:-}" != 1 ]] && [[ "$PLATFORM" != all || "$GENERATE_ONLY" == true || "$DELIVERY_PROFILE" != default ||
        -n "${ZL_BRAND_REQUEST:-}${ZL_BRAND_ASSET_PREFIX:-}${PRIVATE_SOURCE_REPOSITORY}" ||
        "${ZHANLU_DELIVERY_ASSETS_REPOSITORY}" != "${REPO}" || ! -f .github/workflows/build-mobile.yml ]]; then
        return 0
    fi
    local payload response run_id="" run_url=""
    # Phones only accept a plain x.y.z, so a test suffix stays in the Release name.
    payload="$(jq -cn --arg ref "${WORKFLOW_REF}" --arg version "${RELEASE_VERSION}" \
        --arg source "${ZHANLU_DELIVERY_SOURCE_COMMIT}" --arg request "${REQUEST_ID}" \
        '{ref:$ref,inputs:{source_commit:$source,app_version:($version|split("-")[0]),platform:"all",release_version:$version,portal_request_id:$request}}')"
    if [[ "$DRY_RUN" == true ]]; then
        echo -e "${YELLOW}[DRY-RUN]${NC} build-mobile.yml ${payload}"
        return 0
    fi
    if response="$(gh api "repos/${REPO}/actions/workflows/build-mobile.yml/dispatches" \
        --method POST -H "Accept: application/vnd.github+json" \
        -H "X-GitHub-Api-Version: 2026-03-10" --input - <<<"${payload}")"; then
        run_id="$(jq -r '.workflow_run_id // .workflow_run.id // empty' <<<"${response}" 2>/dev/null || true)"
        run_url="$(jq -r '.html_url // .workflow_run.html_url // .url // empty' <<<"${response}" 2>/dev/null || true)"
    fi
    if [[ -z "${run_id}" || -z "${run_url}" ]]; then
        if [[ "${ZL_BUILD_MOBILE:-}" == 1 ]]; then
            failed_workflows+=("build-mobile.yml")
            return 0
        fi
        print_warning "移动端构建未确认触发，桌面发布继续；可在 Actions 中手动运行 build-mobile.yml 补传"
        return 0
    fi
    MOBILE_RUN_JSON="$(jq -cn --argjson runId "${run_id}" --arg url "${run_url}" '{workflow:"build-mobile.yml",runId:$runId,url:$url}')"
    print_success "已触发 build-mobile.yml"
}
# zhanlu_change end

# 使用 workflow_dispatch 触发
trigger_workflow() {
    local workflows=()
    
    case $PLATFORM in
        macos)
            workflows=("stable-macos.yml")
            ;;
        linux)
            workflows=("stable-linux.yml")
            ;;
        windows)
            workflows=("stable-windows.yml")
            ;;
        all)
            workflows=("stable-macos.yml" "stable-linux.yml" "stable-windows.yml")
            ;;
        *)
            print_error "未知平台: $PLATFORM"
            exit 1
            ;;
    esac

    print_info "使用 workflow_dispatch 触发构建..."

    local -a wf_fields=()
    if [[ "$GENERATE_ONLY" == true ]]; then
        wf_fields+=(-f "generate_assets=true")
        print_info "模式: 仅生成 assets（不发布）"
    else
        print_info "模式: 构建并发布"
    fi

    if [[ "$FORCE_VERSION" == true ]]; then
        wf_fields+=(-f "force_version=true")
        print_info "强制更新版本: 是"
    fi

    wf_fields+=(-f "source_branch=${SOURCE_BRANCH}")
    wf_fields+=(-f "source_ref=${SOURCE_BRANCH}")
    wf_fields+=(-f "source_commit=${ZHANLU_DELIVERY_SOURCE_COMMIT}")
    wf_fields+=(-f "delivery_profile=${DELIVERY_PROFILE}")
    if [[ "${DELIVERY_PROFILE}" == private ]]; then
        wf_fields+=(-f "private_brand_digest=${ZL_PRIVATE_BRAND_DIGEST}")
    fi
    wf_fields+=(-f "profile_digest=${ZHANLU_DELIVERY_PROFILE_DIGEST}")
    wf_fields+=(-f "assets_repository=${ZHANLU_DELIVERY_ASSETS_REPOSITORY}")
    wf_fields+=(-f "release_version=${RELEASE_VERSION}")
    local canonical_brand="${ZL_BRAND_REQUEST:-}"
    if [[ "${canonical_brand}" == "Zhanlu" ]]; then
        canonical_brand=""
    fi
    if [[ -n "${canonical_brand}" ]]; then
        wf_fields+=(-f "brand_request=${canonical_brand}")
    fi
    if [[ -n "${ZL_BRAND_ASSET_PREFIX:-}" ]]; then
        wf_fields+=(-f "brand_asset_prefix=${ZL_BRAND_ASSET_PREFIX}")
    fi
    if [[ -n "${OFFICE_COMPONENT_VERSION}" ]]; then
        wf_fields+=(-f "office_component_version=${OFFICE_COMPONENT_VERSION}")
    fi
    wf_fields+=(-f "bundle_codex_runtime=${ZHANLU_BUNDLE_CODEX_RUNTIME}")
    if [[ -n "${REQUEST_ID}" ]]; then
        wf_fields+=(-f "portal_request_id=${REQUEST_ID}")
    fi
    print_info "Codex runtime bundle: ${ZHANLU_BUNDLE_CODEX_RUNTIME}"
    if [[ -n "${VERSION_TIME_PATCH}" ]]; then
        wf_fields+=(-f "version_time_patch=${VERSION_TIME_PATCH}")
        print_info "内部版本补丁号: ${VERSION_TIME_PATCH}"
    fi
    print_info "zhanlu-code 分支: ${SOURCE_BRANCH}"
    if [[ -n "${ZHANLU_CORE_REF}" ]]; then
        wf_fields+=(-f "zhanlu_core_ref=${ZHANLU_CORE_REF}")
        print_info "zhanlu-core Ref: ${ZHANLU_CORE_REF}"
    else
        print_info "内核 Ref: 由源码侧决定" # zhanlu_change
    fi

    local runs_json="[]"
    if [[ -n "${COMPUTER_USE_COMMIT}" ]]; then workflows+=("build-companion.yml"); fi # zhanlu_change
    local -a failed_workflows=() # zhanlu_change
    for workflow in "${workflows[@]}"; do
        local -a dispatch_fields=("${wf_fields[@]}")
        if [[ "$workflow" == stable-linux.yml && -n "${OFFICE_COMPONENT_VERSION}" && "$PLATFORM" == all && "$GENERATE_ONLY" == false ]]; then
            dispatch_fields+=(-f "assemble_office_plugin=true")
        fi
        # zhanlu_change start - companion builds are independent of IDE internals
        if [[ -n "${PRIVATE_SOURCE_REPOSITORY}" ]]; then dispatch_fields+=(-f "private_source_repository=${PRIVATE_SOURCE_REPOSITORY}"); fi
        if [[ "$workflow" == "build-companion.yml" ]]; then
            dispatch_fields=(-f "portal_request_id=${REQUEST_ID}" -f "release_version=${RELEASE_VERSION}"
                -f "release_kind=${RELEASE_KIND}" -f "source_commit=${ZHANLU_DELIVERY_SOURCE_COMMIT}"
                -f "companion_commit=${COMPUTER_USE_COMMIT}" -f "platform=${PLATFORM}"
                -f "generate_assets=${GENERATE_ONLY}" -f "assets_repository=${ZHANLU_DELIVERY_ASSETS_REPOSITORY}"
                -f "private_source_repository=${PRIVATE_SOURCE_REPOSITORY}" -f "companion_repository=${COMPANION_REPOSITORY}")
            if [[ -n "${COMPANION_VERSION}" ]]; then
                dispatch_fields+=(-f "companion_version=${COMPANION_VERSION}")
            fi
        fi
        # zhanlu_change end
        print_info "触发工作流: $workflow"
        if [[ "$DRY_RUN" == true ]]; then
            echo -e "${YELLOW}[DRY-RUN]${NC} gh workflow run ${workflow} --ref ${WORKFLOW_REF} ${dispatch_fields[*]}"
        else
            print_info "执行: GitHub workflow dispatch API ${workflow} --ref ${WORKFLOW_REF} …"
            local payload response
            payload="$(python3 - "${WORKFLOW_REF}" "${dispatch_fields[@]}" <<'PY'
import json, sys
inputs = {}
args = sys.argv[2:]
for index in range(0, len(args), 2):
    value = args[index + 1]
    if value.startswith("="):
        value = value[1:]
    key, _, argument = value.partition("=")
    inputs[key] = argument == "true" if key == "assemble_office_plugin" else argument
print(json.dumps({"ref": sys.argv[1], "inputs": inputs}))
PY
)"
            # zhanlu_change start - one failed platform must not stop dispatching the others
            local run_id="" run_url=""
            if response="$(gh api "repos/${REPO}/actions/workflows/${workflow}/dispatches" \
                --method POST \
                -H "Accept: application/vnd.github+json" \
                -H "X-GitHub-Api-Version: 2026-03-10" \
                --input - <<<"${payload}")"; then
                run_id="$(jq -r '.workflow_run_id // .workflow_run.id // empty' <<<"${response}" 2>/dev/null || true)"
                run_url="$(jq -r '.html_url // .workflow_run.html_url // .url // empty' <<<"${response}" 2>/dev/null || true)"
            fi
            if [[ -z "${run_id}" || -z "${run_url}" ]]; then
                print_error "GitHub dispatch 未返回 ${workflow} 的 run ID/URL；拒绝猜测归属，继续触发其余平台"
                failed_workflows+=("${workflow}")
                continue
            fi
            # zhanlu_change end
            runs_json="$(jq -c --arg workflow "${workflow}" --argjson runId "${run_id}" --arg url "${run_url}" '. + [{workflow: $workflow, runId: $runId, url: $url}]' <<<"${runs_json}")"
        fi

        if [[ "$DRY_RUN" != true ]]; then
            print_success "已触发 $workflow"
        fi
    done

    # zhanlu_change start - publish once, only after every selected platform succeeds
    local npm_run_json="null"
    if [[ "$PUBLISH_NPM" == true && "$GENERATE_ONLY" != true && "$DELIVERY_PROFILE" == "default" && ${#failed_workflows[@]} -eq 0 ]]; then
        if [[ "$DRY_RUN" == true ]]; then
            print_info "[DRY-RUN] publish-package.yml waits for selected platform run IDs; release_kind=${RELEASE_KIND}, source_commit=${ZHANLU_DELIVERY_SOURCE_COMMIT}"
        else
            local npm_payload npm_response npm_run_id npm_run_url
            npm_payload="$(jq -cn --arg ref "${WORKFLOW_REF}" --arg version "${RELEASE_VERSION}" \
                --arg kind "${RELEASE_KIND}" --arg source "${ZHANLU_DELIVERY_SOURCE_COMMIT}" \
                --arg request "${REQUEST_ID}" --arg companion "${COMPUTER_USE_COMMIT}" --arg tag "${NPM_TAG}" \
                --arg companionVersion "${COMPANION_VERSION}" \
                --arg privateSource "${PRIVATE_SOURCE_REPOSITORY}" --arg companionRepo "${COMPANION_REPOSITORY}" --argjson runs "${runs_json}" \
                '{ref:$ref,inputs:({publish_npm:true,release_version:$version,release_kind:$kind,source_commit:$source,request_id:$request,platform_runs:($runs|tojson),companion_commit:$companion,npm_tag:$tag,private_source_repository:$privateSource,companion_repository:$companionRepo} + (if $companionVersion == "" then {} else {companion_version:$companionVersion} end))}')"
            npm_run_id="" npm_run_url=""
            if npm_response="$(gh api "repos/${REPO}/actions/workflows/publish-package.yml/dispatches" \
                --method POST -H "Accept: application/vnd.github+json" \
                -H "X-GitHub-Api-Version: 2026-03-10" --input - <<<"${npm_payload}")"; then
                npm_run_id="$(jq -r '.workflow_run_id // .workflow_run.id // empty' <<<"${npm_response}" 2>/dev/null || true)"
                npm_run_url="$(jq -r '.html_url // .workflow_run.html_url // .url // empty' <<<"${npm_response}" 2>/dev/null || true)"
            fi
            if [[ -z "${npm_run_id}" || -z "${npm_run_url}" ]]; then
                print_error "Package dispatch returned no exact run ID/URL; refusing to guess"
                failed_workflows+=("publish-package.yml")
            else
                npm_run_json="$(jq -cn --argjson runId "${npm_run_id}" --arg url "${npm_run_url}" '{workflow:"publish-package.yml",runId:$runId,url:$url}')"
                print_success "Package publication dispatched: ${npm_run_url}"
            fi
        fi
    fi
    # zhanlu_change end

    trigger_mobile # zhanlu_change - after npm, so a failed mobile dispatch cannot hold back the packages

    if [[ "$DRY_RUN" != true ]]; then
        print_info "查看进度: https://github.com/${REPO}/actions"
        if [[ "${OUTPUT_FORMAT}" == "json" ]]; then
            # zhanlu_change start - keep platform runs compatible and add an optional package run
            jq -cn --arg requestId "${REQUEST_ID}" --argjson runs "${runs_json}" --argjson npmRun "${npm_run_json}" --argjson mobileRun "${MOBILE_RUN_JSON}" \
                '{schemaVersion:"v1",requestId:$requestId,runs:$runs} + (if $npmRun == null then {} else {npmRun:$npmRun} end) + (if $mobileRun == null then {} else {mobileRun:$mobileRun} end)'
            # zhanlu_change end
        fi
    fi
    # zhanlu_change start - a timed-out dispatch may still have started, so recovery stays manual
    if [[ ${#failed_workflows[@]} -gt 0 ]]; then
        print_error "以下工作流未确认触发: ${failed_workflows[*]}；先在 https://github.com/${REPO}/actions 确认没有对应的新运行，再用 --platform 单独补触发"
        exit 1
    fi
    # zhanlu_change end
}

# 主流程
main() {
    echo "========================================"
    echo "  VSCodium Stable 构建触发脚本"
    echo "========================================"
    echo ""

    if [[ -n "$OFFICE_COMPONENT_VERSION" ]]; then
        if [[ ! "$OFFICE_COMPONENT_VERSION" =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ || "${#OFFICE_COMPONENT_VERSION}" -gt 64 ]]; then
            print_error "Office component version must use X.Y.Z (at most 64 characters)"
            exit 1
        fi
        case "${RELEASE_DRAFT:-true}" in
            false|FALSE|0|no|NO)
                print_error "An independent Office version requires a draft Release"
                exit 1
                ;;
        esac
    fi
    require_mobile_support # zhanlu_change
    check_gh_cli
    get_repo_info
    resolve_release_version
    # zhanlu_change start - resolve mutable companion refs once before any release mutation
    if [[ -n "${COMPUTER_USE_REF}" ]]; then
        [[ "${COMPANION_REPOSITORY}" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || { print_error "Configure a private companion repository"; exit 1; }
        local encoded_ref
        encoded_ref="$(jq -rn --arg ref "${COMPUTER_USE_REF}" '$ref|@uri')"
        COMPUTER_USE_COMMIT="$(gh api "repos/${COMPANION_REPOSITORY}/commits/${encoded_ref}" --jq '.sha')"
    fi
    if [[ -n "${COMPUTER_USE_COMMIT}" && ! "${COMPUTER_USE_COMMIT}" =~ ^[a-f0-9]{40}$ ]]; then print_error "Invalid companion commit"; exit 1; fi
    if [[ -n "${COMPANION_VERSION}" ]]; then
        if [[ -z "${COMPUTER_USE_COMMIT}" || "$TRIGGER_MODE" != workflow ||
            ! "${COMPANION_VERSION}" =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-ci1232\.[1-9][0-9]*)?$ ]]; then
            print_error "Independent companion version requires a pinned companion, --workflow and an exact version"
            exit 1
        fi
        if [[ "${RELEASE_KIND}" == formal && "${COMPANION_VERSION}" == *-* ]]; then
            print_error "Formal builds require a stable companion version"
            exit 1
        fi
    fi
    if [[ "${PUBLISH_NPM}" == true ]]; then
        [[ -n "${COMPUTER_USE_COMMIT}" && "$PLATFORM" == all && "$GENERATE_ONLY" == false && "$DELIVERY_PROFILE" == default && "$TRIGGER_MODE" == workflow ]] || { print_error "Joint npm requires a pinned companion, all platforms and default Release output"; exit 1; }
        case "${NPM_TAG}:${RELEASE_VERSION}" in
            ci1232:1.7.0-ci1232.*)
                [[ "${COMPANION_VERSION:-${RELEASE_VERSION}}" == *-ci1232.* ]] || { print_error "ci1232 requires a companion prerelease version"; exit 1; }
                ;;
            latest:*) [[ "${RELEASE_KIND}" == formal ]] || { print_error "latest requires a stable formal version"; exit 1; } ;;
            *) print_error "Invalid joint npm tag"; exit 1 ;;
        esac
    fi
    # zhanlu_change end
    pin_workflow_ref # zhanlu_change - never fan out a mutable ref or a bare commit SHA
    resolve_delivery_pin # zhanlu_change - pin profile source before creating/fanning out release jobs
    ensure_release_target # zhanlu_change - pre-create the exact release before dispatch

    echo ""
    print_info "触发模式: $TRIGGER_MODE"
    print_info "目标平台: $PLATFORM"
    print_info "Release 版本: $RELEASE_VERSION"
    if [[ -n "${VERSION_TIME_PATCH}" ]]; then
        print_info "内部版本补丁号: $VERSION_TIME_PATCH"
    fi
    print_info "zhanlu-code 分支: $SOURCE_BRANCH"
    if [[ -n "${ZHANLU_CORE_REF}" ]]; then
        print_info "zhanlu-core Ref: $ZHANLU_CORE_REF"
    else
        print_info "内核 Ref: 由源码侧决定" # zhanlu_change
    fi
    print_info "仅生成 assets: $GENERATE_ONLY"
    print_info "强制更新版本: $FORCE_VERSION"
    print_info "预览模式: $DRY_RUN"
    echo ""

    case $TRIGGER_MODE in
        dispatch)
            trigger_dispatch
            ;;
        workflow)
            trigger_workflow
            ;;
    esac

    echo ""
    print_success "完成！"
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then main; fi # zhanlu_change - tests source the helpers without triggering
